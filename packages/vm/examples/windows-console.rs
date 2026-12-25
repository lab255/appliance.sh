//! Shows that `appliance-vm shell` is a real terminal on Windows, for the
//! Windows VM job: `windows-console <engine> <running VM>`. It opens the shell
//! in a pseudo-console, which is what Windows Terminal gives a program.

#[cfg(not(windows))]
fn main() {
    eprintln!("This needs Windows.");
    std::process::exit(2);
}

#[cfg(windows)]
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [engine, vm] = args.as_slice() else { panic!("usage: windows-console <engine> <running VM>") };

    let mut terminal = console::Terminal::open(&[engine, "shell", vm], 100, 30);
    terminal.wait_for("$");
    terminal.wait_for_size(100, 30);
    terminal.resize(120, 40);
    terminal.wait_for_size(120, 40);
    terminal.type_line("exit 5");
    assert_eq!(terminal.exit_code(), 5);
    println!("shell: a prompt, a new size and the exit code arrived");

    // Closing the window leaves the session; only the same shell knows WORD.
    let session = [engine, "shell", vm, "--session", "console"];
    let mut terminal = console::Terminal::open(&session, 100, 30);
    terminal.wait_for("$");
    terminal.type_line("WORD=kept; echo now=$WORD=");
    terminal.wait_for("now=kept=");
    terminal.close();
    let mut terminal = console::Terminal::open(&session, 120, 40);
    terminal.wait_for("$");
    terminal.type_line("echo still=$WORD=");
    terminal.wait_for("still=kept=");
    terminal.wait_for_size(120, 40);
    terminal.type_line("exit");
    assert_eq!(terminal.exit_code(), 0);
    println!("session: left, and found again as it was");
}

#[cfg(windows)]
mod console {
    use std::fs::File;
    use std::io::{Read, Write};
    use std::mem::{size_of, zeroed};
    use std::os::windows::io::FromRawHandle;
    use std::ptr::{null, null_mut};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Console::{
        ClosePseudoConsole, CreatePseudoConsole, ResizePseudoConsole, COORD, HPCON,
    };
    use windows_sys::Win32::System::Pipes::CreatePipe;
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, GetExitCodeProcess, InitializeProcThreadAttributeList, UpdateProcThreadAttribute,
        WaitForSingleObject, EXTENDED_STARTUPINFO_PRESENT, PROCESS_INFORMATION,
        PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    };

    const PATIENCE: Duration = Duration::from_secs(30);

    /// A program in a pseudo-console of its own. Not cleaned up after a
    /// failure: that ends this program, and Windows closes the console.
    pub struct Terminal {
        console: HPCON,
        process: HANDLE,
        input: File,
        output: Arc<Mutex<Vec<u8>>>,
        /// How much of the output earlier waits have used up.
        read: usize,
        introduced: bool,
    }

    impl Terminal {
        pub fn open(command: &[&str], columns: i16, rows: i16) -> Terminal {
            let (their_input, input) = pipe();
            let (mut output_end, their_output) = pipe();
            let mut console: HPCON = 0;
            let size = COORD { X: columns, Y: rows };
            // SAFETY: the handles are open, and the console keeps its own copies.
            unsafe {
                let result = CreatePseudoConsole(size, their_input, their_output, 0, &mut console);
                assert!(result >= 0, "no pseudo-console: {result:#x}");
                CloseHandle(their_input);
                CloseHandle(their_output);
            }
            let output = Arc::new(Mutex::new(Vec::new()));
            let seen = output.clone();
            // SAFETY: each handle is ours alone, and handed over once.
            let (input, mut reader) = unsafe {
                let reader = File::from_raw_handle(std::mem::replace(&mut output_end, null_mut()));
                (File::from_raw_handle(input), reader)
            };
            std::thread::spawn(move || {
                let mut buffer = [0; 4096];
                while let Ok(count @ 1..) = reader.read(&mut buffer) {
                    seen.lock().unwrap().extend_from_slice(&buffer[..count]);
                }
            });
            let process = start(console, command);
            Terminal { console, process, input, output, read: 0, introduced: false }
        }

        pub fn resize(&self, columns: i16, rows: i16) {
            // SAFETY: the console is open.
            let result = unsafe { ResizePseudoConsole(self.console, COORD { X: columns, Y: rows }) };
            assert!(result >= 0, "the console was not resized: {result:#x}");
        }

        pub fn type_line(&mut self, line: &str) {
            write!(self.input, "{line}\r").unwrap();
            self.input.flush().unwrap();
        }

        pub fn wait_for(&mut self, text: &str) {
            if !self.sees(text, PATIENCE) {
                let output = self.output.lock().unwrap();
                panic!("'{text}' did not appear. The terminal showed:\n{}", String::from_utf8_lossy(&output).escape_debug());
            }
        }

        /// Until the guest reports this size: it hears of a new one a moment later.
        pub fn wait_for_size(&mut self, columns: i16, rows: i16) {
            let expected = format!("at={rows}x{columns}=");
            for _ in 0..10 {
                self.type_line("echo at=$(stty size | tr ' ' x)=");
                if self.sees(&expected, Duration::from_secs(3)) {
                    return;
                }
            }
            self.wait_for(&expected);
        }

        fn sees(&mut self, text: &str, patience: Duration) -> bool {
            let deadline = Instant::now() + patience;
            while Instant::now() < deadline {
                let output = self.output.lock().unwrap().clone();
                // Newer consoles ask what they are connected to before they go on.
                if !self.introduced && output.windows(3).any(|bytes| bytes == b"\x1b[c") {
                    self.introduced = true;
                    self.input.write_all(b"\x1b[?1;0c").unwrap();
                }
                if plain(&output[self.read..]).contains(text) {
                    self.read = output.len();
                    return true;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            false
        }

        pub fn exit_code(self) -> u32 {
            let mut code = 0;
            self.wait_for_end();
            // SAFETY: both handles are open, and closed only here.
            unsafe {
                assert_ne!(GetExitCodeProcess(self.process, &mut code), 0);
                ClosePseudoConsole(self.console);
                CloseHandle(self.process);
            }
            code
        }

        /// Close the window, whatever runs in it.
        pub fn close(self) {
            // SAFETY: as above.
            unsafe { ClosePseudoConsole(self.console) };
            self.wait_for_end();
            unsafe { CloseHandle(self.process) };
        }

        fn wait_for_end(&self) {
            // SAFETY: the process handle is open.
            let ended = unsafe { WaitForSingleObject(self.process, PATIENCE.as_millis() as u32) };
            assert_eq!(ended, WAIT_OBJECT_0, "the engine did not end with its terminal");
        }
    }

    fn pipe() -> (HANDLE, HANDLE) {
        let (mut read, mut write) = (null_mut(), null_mut());
        // SAFETY: both are valid places for a handle.
        assert_ne!(unsafe { CreatePipe(&mut read, &mut write, null(), 0) }, 0, "no pipe");
        (read, write)
    }

    fn start(console: HPCON, command: &[&str]) -> HANDLE {
        let line = command.iter().map(|word| format!("\"{word}\"")).collect::<Vec<_>>().join(" ");
        let mut line: Vec<u16> = line.encode_utf16().chain([0]).collect();
        // SAFETY: every pointer is to something that lives until the call
        // returns, and the attribute list has the size Windows asked for.
        unsafe {
            let mut size = 0;
            InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size);
            let mut attributes = vec![0usize; size.div_ceil(size_of::<usize>())];
            let mut startup: STARTUPINFOEXW = zeroed();
            startup.lpAttributeList = attributes.as_mut_ptr().cast();
            assert_ne!(InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &mut size), 0);
            // The console itself is the value here, not a pointer to it.
            let attribute = PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize;
            let updated = UpdateProcThreadAttribute(
                startup.lpAttributeList,
                0,
                attribute,
                console as *const _,
                size_of::<HPCON>(),
                null_mut(),
                null(),
            );
            assert_ne!(updated, 0);
            startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
            // Without these the program would write to our own output, when
            // that is a file, and not to its console.
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
            startup.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
            startup.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
            let mut process: PROCESS_INFORMATION = zeroed();
            let started = CreateProcessW(
                null(),
                line.as_mut_ptr(),
                null(),
                null(),
                0,
                EXTENDED_STARTUPINFO_PRESENT,
                null(),
                null(),
                &startup.StartupInfo,
                &mut process,
            );
            assert_ne!(started, 0, "not started: {}", std::io::Error::last_os_error());
            CloseHandle(process.hThread);
            process.hProcess
        }
    }

    /// The text without the codes that move, colour or name things.
    fn plain(output: &[u8]) -> String {
        let text = String::from_utf8_lossy(output);
        let mut chars = text.chars().peekable();
        let mut plain = String::new();
        while let Some(c) = chars.next() {
            if c != '\x1b' {
                plain.push(c);
                continue;
            }
            match chars.next() {
                // Ends at the first letter or sign after the numbers.
                Some('[') => while chars.next().is_some_and(|c| !('@'..='~').contains(&c)) {},
                // Ends at BEL, or at ESC and a backslash.
                Some(']') => {
                    while let Some(c) = chars.next() {
                        if c == '\x07' || (c == '\x1b' && chars.next_if_eq(&'\\').is_some()) {
                            break;
                        }
                    }
                }
                Some('(' | ')') => drop(chars.next()),
                _ => {}
            }
        }
        plain
    }
}
