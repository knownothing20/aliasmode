//! Windows Spaces runs natively. Other commands launch the bundled sidecar.
//!
//! AI clients and Remote MCP start this file by its installed path. It keeps that path and passes
//! the arguments, the environment, stdin, stdout, stderr and the exit code through unchanged.

use std::{
    env,
    ffi::OsString,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
};
#[cfg(windows)]
use windows::Win32::System::Console::{
    STD_ERROR_HANDLE, STD_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};

/// First argument that makes the sidecar program run the MCP helper. Keep in step with sidecar-entry.ts.
const MCP_MODE: &str = "__mcp";
#[cfg(windows)]
const STANDARD_STREAMS: [STD_HANDLE; 3] = [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE];

fn sidecar_command(launcher: &Path, args: impl IntoIterator<Item = OsString>) -> Option<Command> {
    let sidecar = launcher.parent()?.join(if cfg!(windows) {
        "aliasmode-sidecar.exe"
    } else {
        "aliasmode-sidecar"
    });
    let mut command = Command::new(sidecar);
    command.arg(MCP_MODE).args(args);
    Some(command)
}

fn launcher_path() -> std::io::Result<PathBuf> {
    let path = env::current_exe()?;
    // macOS reports the path of a symlink; the sidecar is next to the real file.
    #[cfg(unix)]
    let path = std::fs::canonicalize(path)?;
    Ok(path)
}

fn fail(message: &str) -> ! {
    // stderr may be closed; the exit code still reports the failure.
    let _ = writeln!(std::io::stderr(), "[aliasmode-mcp] {message}");
    std::process::exit(1);
}

fn main() {
    let command = launcher_path()
        .ok()
        .and_then(|launcher| sidecar_command(&launcher, env::args_os().skip(1)));
    let Some(command) = command else {
        fail("the AliasMode installation folder is unavailable");
    };
    let error = run(command);
    fail(&format!("the AliasMode program could not start: {error}"));
}

/// Replaces this process, so the process id, signals and stdio of the client reach the helper.
#[cfg(unix)]
fn run(mut command: Command) -> std::io::Error {
    use std::os::unix::process::CommandExt;
    command.exec()
}

/// Windows has no exec: run the helper as a child with the same stdio and exit with its code.
#[cfg(windows)]
fn run(mut command: Command) -> std::io::Error {
    use std::os::windows::process::CommandExt;
    use windows::Win32::{
        Foundation::{SetHandleInformation, HANDLE_FLAGS, HANDLE_FLAG_INHERIT},
        System::{
            Console::{GetConsoleWindow, GetStdHandle},
            Threading::CREATE_NO_WINDOW,
        },
    };

    // The helper gets its own copies of stdin, stdout and stderr. The client's handles in this
    // process must not reach it as extra inherited handles: the helper clears inheritance on its
    // stdio only, so a program that it starts, such as AliasMode, would keep the client's pipes
    // open and the client would never see the end of the output.
    for id in STANDARD_STREAMS {
        if let Ok(handle) = unsafe { GetStdHandle(id) } {
            if !handle.is_invalid() {
                let _ =
                    unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0)) };
            }
        }
    }
    if command.get_args().eq([MCP_MODE, "spaces"]) {
        drop(command);
        if let Err(error) = detach_private_console() {
            return error;
        }
        return match spaces::run() {
            Ok(code) => std::process::exit(code),
            Err(error) => error,
        };
    }
    // A client that starts this helper without a console must not get a console window for it.
    if unsafe { GetConsoleWindow() }.is_invalid() {
        command.creation_flags(CREATE_NO_WINDOW.0);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return error,
    };
    supervise(&child);
    match child.wait() {
        Ok(status) => std::process::exit(status.code().unwrap_or(1)),
        Err(error) => error,
    }
}

#[cfg(windows)]
fn detach_private_console() -> std::io::Result<()> {
    use std::os::windows::io::{AsRawHandle, BorrowedHandle, IntoRawHandle};
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{GetFileType, FILE_TYPE_PIPE},
        System::{
            Console::{
                FreeConsole, GetConsoleProcessList, GetConsoleWindow, GetStdHandle, SetStdHandle,
            },
            Pipes::{GetNamedPipeInfo, NAMED_PIPE_MODE},
        },
        UI::WindowsAndMessaging::{GetClassNameW, IsWindowVisible},
    };

    let window = unsafe { GetConsoleWindow() };
    if window.is_invalid() || unsafe { IsWindowVisible(window) }.as_bool() {
        return Ok(());
    }
    // Pseudoconsole windows can be invisible while serving an interactive terminal.
    let mut class_name = [0; 32];
    let class_len = unsafe { GetClassNameW(window, &mut class_name) };
    if class_len <= 0
        || !class_name[..class_len as usize]
            .iter()
            .copied()
            .eq("ConsoleWindowClass".encode_utf16())
    {
        return Ok(());
    }

    let mut pipes = Vec::with_capacity(STANDARD_STREAMS.len());
    for id in STANDARD_STREAMS {
        let Ok(handle) = (unsafe { GetStdHandle(id) }) else {
            return Ok(());
        };
        let mut mode = NAMED_PIPE_MODE::default();
        if handle.is_invalid()
            || unsafe { GetNamedPipeInfo(handle, Some(&mut mode), None, None, None) }.is_err()
        {
            return Ok(());
        }
        // Keep a non-inheritable copy before detaching, independently of the standard table.
        let borrowed = unsafe { BorrowedHandle::borrow_raw(handle.0) };
        let Ok(backup) = borrowed.try_clone_to_owned() else {
            return Ok(());
        };
        pipes.push((id, handle, backup));
    }

    let mut attached = [0];
    if unsafe { GetConsoleProcessList(&mut attached) } != 1
        || attached[0] != std::process::id()
        || unsafe { IsWindowVisible(window) }.as_bool()
    {
        return Ok(());
    }
    let _ = unsafe { FreeConsole() };

    // Restore the same streams even if detaching changed the standard handle table.
    let mut restored = Ok(());
    for (id, original, backup) in pipes {
        let original_is_open = unsafe { GetFileType(original) } == FILE_TYPE_PIPE;
        if original_is_open && unsafe { GetStdHandle(id) }.is_ok_and(|handle| handle == original) {
            continue;
        }
        let handle = if original_is_open {
            original
        } else {
            HANDLE(backup.as_raw_handle())
        };
        match unsafe { SetStdHandle(id, handle) } {
            Ok(()) if !original_is_open => {
                // The process now owns the handle stored in its standard table.
                let _ = backup.into_raw_handle();
            }
            Ok(()) => {}
            Err(error) => restored = Err(std::io::Error::other(error.to_string())),
        }
    }
    restored
}

#[cfg(windows)]
#[path = "mcp/spaces.rs"]
mod spaces;

#[cfg(windows)]
fn supervise(child: &std::process::Child) {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::HANDLE,
        System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
        },
    };
    // A client that ends this process also ends the helper, as when the helper was this process.
    // The helper's own children (the Node host and the desktop app) stay outside this job.
    unsafe {
        if let Ok(job) = CreateJobObjectW(None, None) {
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
            .is_ok()
            {
                let _ = AssignProcessToJobObject(job, HANDLE(child.as_raw_handle()));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_the_sidecar_next_to_the_launcher_in_mcp_mode() {
        let launcher = Path::new("install").join(if cfg!(windows) {
            "aliasmode-mcp.exe"
        } else {
            "aliasmode-mcp"
        });
        let command = sidecar_command(
            &launcher,
            ["setup", "--client", "auto", "--yes"].map(OsString::from),
        )
        .expect("launcher folder");
        let expected = Path::new("install").join(if cfg!(windows) {
            "aliasmode-sidecar.exe"
        } else {
            "aliasmode-sidecar"
        });
        assert_eq!(command.get_program(), expected.as_os_str());
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            ["__mcp", "setup", "--client", "auto", "--yes"]
        );
        // The environment is inherited as it is.
        assert_eq!(command.get_envs().count(), 0);
    }
}
