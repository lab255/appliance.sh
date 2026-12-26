//! A byte sequence both sides can produce, so a transfer is checked byte for
//! byte without sending a reference copy.

pub struct Pattern {
    seed: u64,
    offset: u64,
}

fn word(seed: u64, index: u64) -> [u8; 8] {
    let mut z = seed.wrapping_add(index.wrapping_mul(0x9e37_79b9_7f4a_7c15));
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    (z ^ (z >> 31)).to_le_bytes()
}

impl Pattern {
    pub fn new(seed: u64) -> Self {
        Pattern { seed, offset: 0 }
    }

    pub fn fill(&mut self, buf: &mut [u8]) {
        let mut done = 0;
        while done < buf.len() {
            let skip = (self.offset % 8) as usize;
            let bytes = word(self.seed, self.offset / 8);
            let n = (8 - skip).min(buf.len() - done);
            buf[done..done + n].copy_from_slice(&bytes[skip..skip + n]);
            done += n;
            self.offset += n as u64;
        }
    }

    /// Does `buf` continue the sequence?
    pub fn matches(&mut self, buf: &[u8], scratch: &mut Vec<u8>) -> bool {
        scratch.resize(buf.len(), 0);
        self.fill(scratch);
        scratch.as_slice() == buf
    }
}
