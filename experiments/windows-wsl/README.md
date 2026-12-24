# Experiment: proving Windows VMs

Throwaway. Not product code and not for merging. The results are in the pull request.

| File          | What it is                                                                                            |
| ------------- | ----------------------------------------------------------------------------------------------------- |
| `prove.ps1`   | The whole experiment. The CI jobs and a real PC run this same file.                                   |
| `probe/`      | Test program for byte streams over `wsl.exe` standard input/output. One source for Windows and Linux. |
| `preview.mjs` | Loads a Vite page the way a browser does and checks live reload.                                      |
| `vite-app.sh` | Makes that Vite page inside the VM.                                                                   |

## Run it on a Windows 11 PC

You need WSL 2 (`wsl --version` works), Node 22 or newer, and an internet connection. No administrator rights.

1. Get the programs. Either download the `bin` artifact from the latest run of "Experiment: Windows WSL2" and unpack
   it as `bin` in this checkout, or build them with Rust:

   ```powershell
   mkdir bin
   cargo build --release --manifest-path packages/vm/Cargo.toml
   copy packages/vm/target/release/appliance-vm.exe bin/
   rustup target add x86_64-unknown-linux-musl
   cd experiments/windows-wsl/probe
   cargo build --release
   cargo build --release --target x86_64-unknown-linux-musl
   cd ../../..
   copy experiments/windows-wsl/probe/target/release/wslprobe.exe bin/
   copy experiments/windows-wsl/probe/target/x86_64-unknown-linux-musl/release/wslprobe bin/
   ```

2. From the root of the checkout:

   ```powershell
   powershell -ExecutionPolicy Bypass -File experiments/windows-wsl/prove.ps1 -Vm bin/appliance-vm-exec.exe -Probe bin/wslprobe.exe -GuestProbe bin/wslprobe
   ```

   `appliance-vm-exec.exe` comes only with the artifact; it is the engine with one flag changed. Use `appliance-vm.exe`
   to test the engine as it is on `main`.

The answers are in `wslproof-results/results.md`. The `.log` files beside it contain your Windows user name in paths, so
read them before sharing.

## What it touches

- It makes WSL distros with random names (`wslproof-raw-…`, `appliance-vm-wslproof-…`) and removes only those.
- The engine gets a temporary home folder, so `~/.appliance` is not used.
- It never runs `wsl --shutdown`, `--update`, `--install` or `--set-default`, and never edits `.wslconfig`.
- Windows may ask whether `appliance-vm.exe` may accept network connections. If you refuse, the Docker check fails and
  everything else still works.
- If it is stopped half way, `wsl --list` shows what is left; `wsl --unregister <name>` removes it.
