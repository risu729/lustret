//! Tells how much memory the Container needs.

use std::fs;
use std::io::{self, Write};
use std::os::fd::AsFd;

use rustix::event::{PollFd, PollFlags, Timespec, poll};

const PAUSE: Timespec = Timespec {
    tv_sec: 1,
    tv_nsec: 0,
};
/// In KiB, as Linux counts.
const STEP: u64 = 16 << 10;

/// The most that was in use, in KiB.
#[derive(Default)]
struct Peak {
    /// What programs need.
    used: u64,
    /// The same with the files that Linux keeps in memory while there is room.
    filled: u64,
}

/// The number after this name at the start of a line.
fn number(text: &str, name: &str) -> Option<u64> {
    let line = text.lines().find_map(|line| line.strip_prefix(name))?;
    line.split_ascii_whitespace().next()?.parse().ok()
}

impl Peak {
    /// Both peaks in steps of 16 MiB, all there is, and how many processes Linux has
    /// killed for want of memory. That number is -1 if the kernel does not tell.
    fn line(&mut self, memory: &str, counts: &str) -> Option<String> {
        let total = number(memory, "MemTotal:")?;
        let used = total.saturating_sub(number(memory, "MemAvailable:")?);
        let filled = total.saturating_sub(number(memory, "MemFree:")?);
        self.used = self.used.max(used);
        self.filled = self.filled.max(filled);
        let [used, filled] = [self.used, self.filled].map(|size| size / STEP * 16);
        let killed = number(counts, "oom_kill ").map_or("-1".to_owned(), |count| count.to_string());
        Some(format!("{used} {filled} {} {killed}", total >> 10))
    }
}

/// Writes a line for each new peak until the input ends.
///
/// # Errors
///
/// Fails if Linux does not tell or nobody reads the lines any more.
pub fn watch(input: impl AsFd, mut output: impl Write) -> io::Result<()> {
    let mut peak = Peak::default();
    let mut last = String::new();
    loop {
        let memory = fs::read_to_string("/proc/meminfo")?;
        let counts = fs::read_to_string("/proc/vmstat").unwrap_or_default();
        let line = peak.line(&memory, &counts);
        let line = line.ok_or(io::ErrorKind::InvalidData)?;
        if line != last {
            writeln!(output, "{line}")?;
            output.flush()?;
            last = line;
        }
        // The controller never writes, so only the end can come.
        if poll(&mut [PollFd::new(&input, PollFlags::IN)], Some(&PAUSE))? > 0 {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader};
    use std::time::{Duration, Instant};

    use super::*;

    fn memory(free: u64, available: u64) -> String {
        format!(
            "MemTotal:        8140800 kB\nMemFree:    {free} kB\nMemAvailable: {available} kB\n\
             Buffers:  1 kB\n"
        )
    }

    #[test]
    fn keeps_each_peak() {
        let mut peak = Peak::default();
        let mut line = |free, available, counts| peak.line(&memory(free, available), counts);
        let counts = "nr_free_pages 5\noom_kill 0\noom_kill_x 7\n";
        let want = |text: &str| Some(text.to_owned());
        assert_eq!(line(7_092_224, 7_616_512, counts), want("512 1024 7950 0"));
        // Less is no new peak, and each counts for itself.
        assert_eq!(line(8_000_000, 8_000_000, counts), want("512 1024 7950 0"));
        let killed = "oom_kill 2\n";
        assert_eq!(line(8_000_000, 7_092_224, killed), want("1024 1024 7950 2"));
        assert_eq!(line(8_000_000, 8_000_000, ""), want("1024 1024 7950 -1"));
    }

    #[test]
    fn makes_nothing_up() {
        let whole = memory(1, 1);
        for name in ["MemTotal", "MemFree", "MemAvailable"] {
            let text = whole.replace(name, "Other");
            assert_eq!(Peak::default().line(&text, ""), None, "{name}");
        }
        assert_eq!(
            Peak::default().line(&whole.replace("1 kB", "x kB"), ""),
            None
        );
    }

    #[test]
    fn tells_the_memory_of_this_machine_until_its_input_ends() {
        let (input, hold) = io::pipe().unwrap();
        let (read, output) = io::pipe().unwrap();
        let watching = std::thread::spawn(move || watch(input, output));
        let mut lines = BufReader::new(read).lines();
        let first = lines.next().unwrap().unwrap();
        let numbers: Vec<i64> = first.split(' ').map(|part| part.parse().unwrap()).collect();
        let [used, filled, total, killed] = numbers[..] else {
            panic!("{first}");
        };
        assert!(
            0 <= used && used <= total && 0 <= filled && filled <= total,
            "{first}"
        );
        assert!(killed >= -1);
        assert!(!watching.is_finished());
        let end = Instant::now();
        drop(hold);
        watching.join().unwrap().unwrap();
        assert!(
            end.elapsed() < Duration::from_millis(900),
            "waited for the next second"
        );
    }
}
