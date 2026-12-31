//! A minimal vhost-user-net device: virtqueues on one side, one raw Ethernet
//! frame per datagram on the other. This is the extra piece Cloud Hypervisor
//! needs, because it has no raw-frame socket backend of its own.

use anyhow::{anyhow, Result};
use std::io::{Read, Write};
use std::os::fd::RawFd;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use vhost::vhost_user::message::{VhostUserProtocolFeatures, VhostUserVirtioFeatures};
use vhost::vhost_user::Listener;
use vhost_user_backend::{VhostUserBackendMut, VhostUserDaemon, VringRwLock, VringT};
use virtio_queue::{QueueOwnedT, QueueT};
use vm_memory::{GuestAddressSpace, GuestMemoryAtomic, GuestMemoryMmap};
use vmm_sys_util::epoll::EventSet;

const RX: usize = 0;
const TX: usize = 1;
/// Epoll token of the frame socket; the framework owns the tokens up to
/// and including the queue count.
const FRAMES: u16 = 3;
const VIRTIO_F_VERSION_1: u64 = 1 << 32;
/// virtio_net_hdr_v1. No offloads are offered, so it is always zero.
const HEADER: usize = 12;

struct Net {
    frames: RawFd,
    mem: GuestMemoryAtomic<GuestMemoryMmap>,
}

type Ring = VringRwLock<GuestMemoryAtomic<GuestMemoryMmap>>;

impl Net {
    fn transmit(&self, ring: &Ring) -> std::io::Result<()> {
        let mem = self.mem.memory();
        let mut state = ring.get_mut();
        let mut used = false;
        while let Some(chain) = state.get_queue_mut().pop_descriptor_chain(mem.clone()) {
            let head = chain.head_index();
            let mut packet = Vec::with_capacity(1600);
            if let Ok(mut reader) = chain.reader(&mem) {
                let _ = reader.read_to_end(&mut packet);
            }
            if packet.len() > HEADER {
                let frame = &packet[HEADER..];
                unsafe { libc::send(self.frames, frame.as_ptr().cast(), frame.len(), 0) };
            }
            state.get_queue_mut().add_used(&*mem, head, 0).map_err(std::io::Error::other)?;
            used = true;
        }
        if used {
            state.signal_used_queue()?;
        }
        Ok(())
    }

    /// Leaves frames in the socket when the guest has no buffer posted, so
    /// nothing is lost; the guest's next kick on the ring resumes.
    fn receive(&self, ring: &Ring) -> std::io::Result<()> {
        let mem = self.mem.memory();
        let mut state = ring.get_mut();
        let mut used = false;
        let mut buf = vec![0u8; HEADER + 65600];
        buf[10] = 1; // num_buffers
        loop {
            let Some(chain) = state.get_queue_mut().pop_descriptor_chain(mem.clone()) else { break };
            let n = unsafe {
                libc::recv(self.frames, buf[HEADER..].as_mut_ptr().cast(), buf.len() - HEADER, libc::MSG_DONTWAIT)
            };
            if n <= 0 {
                state.get_queue_mut().go_to_previous_position();
                break;
            }
            let head = chain.head_index();
            let total = HEADER + n as usize;
            let written = match chain.writer(&mem).map(|mut w| w.write_all(&buf[..total])) {
                Ok(Ok(())) => total as u32,
                _ => 0,
            };
            state.get_queue_mut().add_used(&*mem, head, written).map_err(std::io::Error::other)?;
            used = true;
        }
        if used {
            state.signal_used_queue()?;
        }
        Ok(())
    }
}

impl VhostUserBackendMut for Net {
    type Bitmap = ();
    type Vring = Ring;

    fn num_queues(&self) -> usize {
        2
    }
    fn max_queue_size(&self) -> usize {
        1024
    }
    fn features(&self) -> u64 {
        VIRTIO_F_VERSION_1 | VhostUserVirtioFeatures::PROTOCOL_FEATURES.bits()
    }
    fn protocol_features(&self) -> VhostUserProtocolFeatures {
        VhostUserProtocolFeatures::MQ
            | VhostUserProtocolFeatures::REPLY_ACK
            | VhostUserProtocolFeatures::CONFIGURE_MEM_SLOTS
    }
    fn set_event_idx(&mut self, _enabled: bool) {}
    fn update_memory(&mut self, mem: GuestMemoryAtomic<GuestMemoryMmap>) -> std::io::Result<()> {
        self.mem = mem;
        Ok(())
    }
    fn handle_event(&mut self, event: u16, _set: EventSet, rings: &[Ring], _thread: usize) -> std::io::Result<()> {
        match event as usize {
            TX => self.transmit(&rings[TX]),
            RX => self.receive(&rings[RX]),
            _ if event == FRAMES => self.receive(&rings[RX]),
            _ => Ok(()),
        }
    }
}

pub fn serve(socket: PathBuf, frames: RawFd) -> Result<()> {
    let mem = GuestMemoryAtomic::new(GuestMemoryMmap::<()>::new());
    let backend = Arc::new(RwLock::new(Net { frames, mem: mem.clone() }));
    let mut listener = Listener::new(&socket, true).map_err(|e| anyhow!("{e:?}"))?;
    let mut daemon = VhostUserDaemon::new("vhost-user-net".into(), backend, mem).map_err(|e| anyhow!("{e:?}"))?;
    // Edge-triggered: with level triggering a guest that posts no buffers
    // would spin this thread.
    for handler in daemon.get_epoll_handlers() {
        handler.register_listener(frames, EventSet::IN | EventSet::EDGE_TRIGGERED, FRAMES as u64)?;
    }
    std::thread::spawn(move || {
        let done = daemon.start(&mut listener).and_then(|()| daemon.wait());
        eprintln!("vhost-user-net: connection ended: {done:?}");
    });
    Ok(())
}
