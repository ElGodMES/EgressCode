//! ECP3 inherits the server-selected directory on the stderr handle. Send ECP3, one policy
//! byte (0 protected, 1 registry-authorized worktree), u32le root length, then UTF-8. On READY send 0
//! (abort) or 1, u32le path byte length, u32le text byte length, path, then text.
//! The helper sends one byte per response and exits after its terminal response.
//! EOF between frames is silent; EOF inside a frame returns INVALID.

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    match windows::run(&mut std::io::stdin().lock(), &mut std::io::stdout().lock()) {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(_) => std::process::ExitCode::FAILURE,
    }
}

#[cfg(not(windows))]
fn main() -> std::process::ExitCode {
    std::process::ExitCode::FAILURE
}

#[cfg(windows)]
mod windows {
    use std::io::{self, Read, Write};
    use std::os::windows::io::AsHandle;
    use std::path::Path;
    use workspace_publisher_proof::{PendingWorkspaceRoot, PublishOutcome};

    const MAX_ROOT_BYTES: usize = 4 * 32_767;
    const MAX_PATH_BYTES: usize = 1_000;
    // WorkspaceFileSystem.WORKSPACE_REPLACE_MAX_NEW_CHARS is in JS UTF-16 units.
    const MAX_TEXT_UNITS: usize = 16_000;
    const MAX_TEXT_BYTES: usize = 3 * MAX_TEXT_UNITS;

    #[repr(u8)]
    #[derive(Clone, Copy)]
    enum Status {
        Ready = 0,
        Published = 1,
        Aborted = 2,
        Invalid = 3,
        Unsupported = 4,
        Denied = 5,
        Missing = 6,
        Io = 7,
        ExistsEmpty = 8,
        ExistsNonempty = 9,
        ExistsUnknown = 10,
    }

    fn respond(output: &mut impl Write, status: Status) -> io::Result<()> {
        output.write_all(&[status as u8])?;
        output.flush()
    }

    fn invalid() -> io::Error {
        io::Error::new(io::ErrorKind::InvalidInput, "invalid ECP3 frame")
    }

    fn read_length(input: &mut impl Read, min: usize, max: usize) -> io::Result<usize> {
        let mut bytes = [0; 4];
        input.read_exact(&mut bytes)?;
        let length = u32::from_le_bytes(bytes) as usize;
        if !(min..=max).contains(&length) {
            return Err(invalid());
        }
        Ok(length)
    }

    fn read_utf8(input: &mut impl Read, length: usize) -> io::Result<String> {
        let mut bytes = vec![0; length];
        input.read_exact(&mut bytes)?;
        String::from_utf8(bytes).map_err(|_| invalid())
    }

    fn receive_root(input: &mut impl Read) -> io::Result<Option<PendingWorkspaceRoot>> {
        let mut start = [0];
        if input.read(&mut start)? == 0 {
            return Ok(None);
        }
        let mut rest = [0; 3];
        input.read_exact(&mut rest)?;
        if start[0] != b'E' || rest != *b"CP3" {
            return Err(invalid());
        }
        let mut policy = [0];
        input.read_exact(&mut policy)?;
        let registered_worktree = match policy[0] {
            0 => false,
            1 => true,
            _ => return Err(invalid()),
        };
        let root_len = read_length(input, 1, MAX_ROOT_BYTES)?;
        let root = read_utf8(input, root_len)?;
        if root.contains('\0') {
            return Err(invalid());
        }
        let authority = std::fs::File::from(io::stderr().as_handle().try_clone_to_owned()?);
        PendingWorkspaceRoot::open(&root, &authority, registered_worktree).map(Some)
    }

    fn receive_operation(
        input: &mut impl Read,
        root: PendingWorkspaceRoot,
    ) -> io::Result<Option<Status>> {
        let mut opcode = [0];
        if input.read(&mut opcode)? == 0 {
            return Ok(None);
        }
        match opcode[0] {
            0 => Ok(Some(Status::Aborted)),
            1 => {
                let path_len = read_length(input, 1, MAX_PATH_BYTES)?;
                let text_len = read_length(input, 0, MAX_TEXT_BYTES)?;
                let path = read_utf8(input, path_len)?;
                let text = read_utf8(input, text_len)?;
                if text.contains('\0') || text.encode_utf16().count() > MAX_TEXT_UNITS {
                    return Err(invalid());
                }
                let outcome = root.publish(Path::new(&path), text.as_bytes())?;
                Ok(Some(match outcome {
                    PublishOutcome::Published => Status::Published,
                    PublishOutcome::ExistsEmpty => Status::ExistsEmpty,
                    PublishOutcome::ExistsNonempty => Status::ExistsNonempty,
                    PublishOutcome::ExistsUnknown => Status::ExistsUnknown,
                }))
            }
            _ => Err(invalid()),
        }
    }

    fn error_status(error: &io::Error) -> Status {
        match error.kind() {
            io::ErrorKind::UnexpectedEof | io::ErrorKind::InvalidInput => Status::Invalid,
            io::ErrorKind::Unsupported | io::ErrorKind::InvalidData => Status::Unsupported,
            io::ErrorKind::PermissionDenied => Status::Denied,
            io::ErrorKind::NotFound => Status::Missing,
            _ => Status::Io,
        }
    }

    pub fn run(input: &mut impl Read, output: &mut impl Write) -> io::Result<()> {
        let root = match receive_root(input) {
            Ok(Some(root)) => root,
            Ok(None) => return Ok(()),
            Err(error) => return respond(output, error_status(&error)),
        };
        respond(output, Status::Ready)?;
        match receive_operation(input, root) {
            Ok(Some(status)) => respond(output, status),
            Ok(None) => Ok(()),
            Err(error) => respond(output, error_status(&error)),
        }
    }
}
