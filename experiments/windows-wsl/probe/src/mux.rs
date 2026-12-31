//! Many streams on one pipe pair. Frame: kind u8, stream u32, length u32,
//! payload. Each direction of a stream has a byte window, so a stream nobody
//! reads cannot stall the others.

use crate::{HalfWrite, Halves};
use std::collections::{HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex};

const OPEN: u8 = 0;
const OPENED: u8 = 1;
const DATA: u8 = 2;
const FIN: u8 = 3;
const RESET: u8 = 4;
const WINDOW: u8 = 5;

const WINDOW_BYTES: usize = 1024 * 1024;
const FRAME_BYTES: usize = 32 * 1024;

#[derive(Default)]
struct State {
    opened: bool,
    queue: VecDeque<Vec<u8>>,
    /// Bytes already taken from the front chunk.
    taken: usize,
    /// Bytes read here and not yet given back as window.
    unacked: usize,
    credit: usize,
    finished: bool,
    sent_fin: bool,
    dead: bool,
}

struct Stream {
    id: u32,
    mux: Arc<Mux>,
    shared: Arc<(Mutex<State>, Condvar)>,
}
impl Drop for Stream {
    fn drop(&mut self) {
        self.mux.streams.lock().unwrap().remove(&self.id);
        let clean = {
            let s = self.shared.0.lock().unwrap();
            s.dead || (s.finished && s.sent_fin)
        };
        if !clean {
            let _ = self.mux.send(RESET, self.id, &[]);
        }
    }
}

pub struct Mux {
    out: Mutex<Box<dyn Write + Send>>,
    streams: Mutex<HashMap<u32, Arc<(Mutex<State>, Condvar)>>>,
    next: AtomicU32,
}

pub type OnOpen = fn(u16) -> io::Result<Halves>;

impl Mux {
    pub fn new(out: Box<dyn Write + Send>) -> Arc<Self> {
        Arc::new(Mux { out: Mutex::new(out), streams: Mutex::default(), next: AtomicU32::new(1) })
    }

    fn send(&self, kind: u8, id: u32, payload: &[u8]) -> io::Result<()> {
        let mut frame = Vec::with_capacity(9 + payload.len());
        frame.push(kind);
        frame.extend_from_slice(&id.to_le_bytes());
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(payload);
        let mut out = self.out.lock().unwrap();
        out.write_all(&frame)?;
        out.flush()
    }

    fn add(self: &Arc<Self>, id: u32) -> Stream {
        let shared = Arc::new((Mutex::new(State { credit: WINDOW_BYTES, ..State::default() }), Condvar::new()));
        self.streams.lock().unwrap().insert(id, shared.clone());
        Stream { id, mux: self.clone(), shared }
    }

    pub fn open(self: &Arc<Self>, port: u16) -> io::Result<Halves> {
        let stream = self.add(self.next.fetch_add(1, Ordering::Relaxed));
        self.send(OPEN, stream.id, &port.to_le_bytes())?;
        {
            let mut s = stream.shared.0.lock().unwrap();
            while !s.opened && !s.dead {
                s = stream.shared.1.wait(s).unwrap();
            }
            if s.dead {
                return Err(io::Error::new(io::ErrorKind::ConnectionRefused, "guest refused the stream"));
            }
        }
        Ok(halves(stream))
    }

    /// Read frames until the pipe closes. Never writes, so it cannot deadlock
    /// with a peer that is itself blocked writing.
    pub fn run<R: Read>(self: Arc<Self>, mut input: R, on_open: Option<OnOpen>) {
        let mut head = [0u8; 9];
        while input.read_exact(&mut head).is_ok() {
            let id = u32::from_le_bytes(head[1..5].try_into().unwrap());
            let len = u32::from_le_bytes(head[5..9].try_into().unwrap()) as usize;
            if len > FRAME_BYTES {
                eprintln!("mux: corrupt frame (kind {}, length {len})", head[0]);
                break;
            }
            let mut payload = vec![0u8; len];
            if input.read_exact(&mut payload).is_err() {
                break;
            }
            if head[0] == OPEN {
                let Some(dial) = on_open else { continue };
                let port = u16::from_le_bytes([payload[0], payload[1]]);
                let stream = self.add(id);
                std::thread::spawn(move || match dial(port) {
                    Ok(target) => {
                        if stream.mux.send(OPENED, id, &[]).is_ok() {
                            crate::splice(halves(stream), target);
                        }
                    }
                    Err(e) => eprintln!("agent: port {port}: {e}"),
                });
                continue;
            }
            let Some(shared) = self.streams.lock().unwrap().get(&id).cloned() else { continue };
            let mut s = shared.0.lock().unwrap();
            match head[0] {
                OPENED => s.opened = true,
                DATA => s.queue.push_back(payload),
                FIN => s.finished = true,
                RESET => s.dead = true,
                WINDOW => s.credit += u32::from_le_bytes(payload[..4].try_into().unwrap()) as usize,
                other => eprintln!("mux: unknown frame {other}"),
            }
            shared.1.notify_all();
        }
        for shared in self.streams.lock().unwrap().values() {
            shared.0.lock().unwrap().dead = true;
            shared.1.notify_all();
        }
    }
}

fn halves(stream: Stream) -> Halves {
    let stream = Arc::new(stream);
    (Box::new(MuxRead(stream.clone())), Box::new(MuxWrite(stream)))
}

struct MuxRead(Arc<Stream>);
impl Read for MuxRead {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let (lock, wake) = &*self.0.shared;
        let mut s = lock.lock().unwrap();
        while s.queue.is_empty() && !s.finished && !s.dead {
            s = wake.wait(s).unwrap();
        }
        let Some(chunk) = s.queue.front() else {
            return if s.finished { Ok(0) } else { Err(io::ErrorKind::ConnectionReset.into()) };
        };
        let n = (chunk.len() - s.taken).min(buf.len());
        buf[..n].copy_from_slice(&chunk[s.taken..s.taken + n]);
        if s.taken + n == chunk.len() {
            s.queue.pop_front();
            s.taken = 0;
        } else {
            s.taken += n;
        }
        s.unacked += n;
        let give_back = if s.unacked >= WINDOW_BYTES / 2 { std::mem::take(&mut s.unacked) } else { 0 };
        drop(s);
        if give_back > 0 {
            self.0.mux.send(WINDOW, self.0.id, &(give_back as u32).to_le_bytes())?;
        }
        Ok(n)
    }
}

struct MuxWrite(Arc<Stream>);
impl Write for MuxWrite {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let (lock, wake) = &*self.0.shared;
        let mut s = lock.lock().unwrap();
        while s.credit == 0 && !s.dead {
            s = wake.wait(s).unwrap();
        }
        if s.dead {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        let n = s.credit.min(buf.len()).min(FRAME_BYTES);
        s.credit -= n;
        drop(s);
        self.0.mux.send(DATA, self.0.id, &buf[..n])?;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
impl HalfWrite for MuxWrite {
    fn finish(self: Box<Self>) {
        self.0.shared.0.lock().unwrap().sent_fin = true;
        let _ = self.0.mux.send(FIN, self.0.id, &[]);
    }
    fn abort(self: Box<Self>) {
        let was_dead = std::mem::replace(&mut self.0.shared.0.lock().unwrap().dead, true);
        self.0.shared.1.notify_all();
        if !was_dead {
            let _ = self.0.mux.send(RESET, self.0.id, &[]);
        }
    }
}
