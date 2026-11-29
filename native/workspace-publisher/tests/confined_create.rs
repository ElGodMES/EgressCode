#![cfg(windows)]

use std::ffi::c_void;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::{AsRawHandle, RawHandle};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc;
use std::thread;
use workspace_publisher_proof::{
    RootIdentity, VerifiedWorkspaceRoot, probe_publish_after_traversal, publish_missing,
    publish_missing_from,
};

const DIR_FLAGS: u32 = 0x0220_0000; // BACKUP_SEMANTICS | OPEN_REPARSE_POINT

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let parent = Path::new(env!("CARGO_MANIFEST_DIR")).join("target");
        fs::create_dir_all(&parent).unwrap();
        let parent = parent.canonicalize().unwrap();
        let path = parent.join(format!(
            "ntfs-proof-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn dir(&self, relative: &str) -> PathBuf {
        let path = self.0.join(relative);
        fs::create_dir_all(&path).unwrap();
        path
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        // Only remove the unique directory this test created, never a redirected fixture root.
        assert_eq!(self.0.canonicalize().unwrap(), self.0);
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn directory(path: &Path) -> File {
    OpenOptions::new()
        .read(true)
        .share_mode(7)
        .custom_flags(DIR_FLAGS)
        .open(path)
        .unwrap()
}

fn pin(path: &Path) -> VerifiedWorkspaceRoot {
    let authority = RootIdentity::from_authorized_handle(&directory(path)).unwrap();
    eprintln!("fixed local NTFS fixture {path:?}, identity {authority:?}");
    VerifiedWorkspaceRoot::pin(&directory(path), &authority).unwrap()
}

fn entries(path: &Path) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(path)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort_unstable();
    names
}

#[test]
fn creates_missing_and_never_clobbers_empty_or_nonempty() {
    let fixture = Fixture::new();
    let parent = fixture.dir("workspace/parent");
    let root = pin(&fixture.0.join("workspace"));
    fs::write(parent.join("empty.txt"), []).unwrap();
    fs::write(parent.join("existing.txt"), b"sentinel").unwrap();

    publish_missing(&root, Path::new("parent/new.txt"), b"complete").unwrap();
    for name in ["parent/empty.txt", "parent/existing.txt", "parent/new.txt"] {
        assert_eq!(
            publish_missing(&root, Path::new(name), b"overwritten")
                .unwrap_err()
                .kind(),
            io::ErrorKind::AlreadyExists,
            "{name}"
        );
    }
    assert_eq!(fs::read(parent.join("empty.txt")).unwrap(), b"");
    assert_eq!(fs::read(parent.join("existing.txt")).unwrap(), b"sentinel");
    assert_eq!(fs::read(parent.join("new.txt")).unwrap(), b"complete");
    assert_eq!(entries(&parent), ["empty.txt", "existing.txt", "new.txt"]);
}

struct OnRead<F> {
    before: Option<F>,
    bytes: &'static [u8],
    fail_at_end: bool,
}

impl<F: FnOnce()> Read for OnRead<F> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if let Some(before) = self.before.take() {
            before();
        }
        if self.bytes.is_empty() && self.fail_at_end {
            return Err(io::Error::other("synthetic reader failure"));
        }
        self.bytes.read(buf)
    }
}

#[test]
fn concurrent_staged_writers_publish_one_complete_file() {
    let fixture = Fixture::new();
    let parent = fixture.dir("workspace/parent");
    let root = pin(&fixture.0.join("workspace"));
    let payloads = [
        &b"writer-a complete"[..],
        &b"writer-b different complete"[..],
    ];
    let destination = parent.join("result.txt");
    let results = thread::scope(|scope| {
        let (a_tx, a_rx) = mpsc::channel();
        let (b_tx, b_rx) = mpsc::channel();
        let run = |bytes, ready, peer| {
            let destination = &destination;
            let root = &root;
            scope.spawn(move || {
                // Synchronize at EOF, after each contender has written its entire staging file.
                struct AtEof<'a> {
                    bytes: &'static [u8],
                    ready: mpsc::Sender<()>,
                    peer: mpsc::Receiver<()>,
                    destination: &'a Path,
                }
                impl Read for AtEof<'_> {
                    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
                        if self.bytes.is_empty() {
                            assert_eq!(
                                fs::symlink_metadata(self.destination).unwrap_err().kind(),
                                io::ErrorKind::NotFound
                            );
                            self.ready.send(()).map_err(io::Error::other)?;
                            self.peer.recv().map_err(io::Error::other)?;
                        }
                        self.bytes.read(out)
                    }
                }
                publish_missing_from(
                    root,
                    Path::new("parent/result.txt"),
                    AtEof {
                        bytes,
                        ready,
                        peer,
                        destination,
                    },
                )
            })
        };
        [run(payloads[0], a_tx, b_rx), run(payloads[1], b_tx, a_rx)]
            .map(|worker| worker.join().unwrap())
    });
    let winner = match results {
        [Ok(()), Err(error)] if error.kind() == io::ErrorKind::AlreadyExists => 0,
        [Err(error), Ok(())] if error.kind() == io::ErrorKind::AlreadyExists => 1,
        results => panic!("expected one success and one collision, got {results:?}"),
    };
    assert_eq!(fs::read(destination).unwrap(), payloads[winner]);
    assert_eq!(entries(&parent), ["result.txt"]);
}

#[test]
fn ordinary_staging_file_cannot_be_read_or_hard_linked_during_write() {
    let fixture = Fixture::new();
    let workspace = fixture.dir("workspace");
    let root = pin(&workspace);
    publish_missing_from(
        &root,
        Path::new("new.txt"),
        OnRead {
            before: Some(|| {
                let names = entries(&workspace);
                assert_eq!(names.len(), 1);
                assert!(names[0].starts_with(".ec-publish-"));
                let stage = workspace.join(&names[0]);
                let read = fs::read(&stage).unwrap_err();
                let link = fs::hard_link(&stage, workspace.join("alias.txt"));
                eprintln!("open stage to read: {read}; hard-link stage: {link:?}");
                assert_eq!(read.raw_os_error(), Some(32));
                assert!(link.is_err());
            }),
            bytes: b"complete staging contents",
            fail_at_end: false,
        },
    )
    .unwrap();
    assert_eq!(entries(&workspace), ["new.txt"]);
    assert_eq!(
        fs::read(workspace.join("new.txt")).unwrap(),
        b"complete staging contents"
    );
}

#[test]
fn partial_read_failure_removes_only_our_stage() {
    let fixture = Fixture::new();
    let parent = fixture.dir("workspace/parent");
    let root = pin(&fixture.0.join("workspace"));
    fs::write(parent.join("sentinel.txt"), b"unchanged").unwrap();
    let error = publish_missing_from(
        &root,
        Path::new("parent/result.txt"),
        OnRead {
            before: Some(|| assert!(!parent.join("result.txt").exists())),
            bytes: b"partial bytes",
            fail_at_end: true,
        },
    )
    .unwrap_err();
    assert_eq!(error.to_string(), "synthetic reader failure");
    assert_eq!(entries(&parent), ["sentinel.txt"]);
    assert_eq!(fs::read(parent.join("sentinel.txt")).unwrap(), b"unchanged");
}

#[test]
fn rejects_a_different_root_after_path_replacement() {
    let fixture = Fixture::new();
    let path = fixture.dir("workspace");
    let authorized = directory(&path);
    let expected = RootIdentity::from_authorized_handle(&authorized).unwrap();
    drop(authorized);
    fs::rename(&path, fixture.0.join("old-workspace")).unwrap();
    let same_path = fixture.dir("workspace");
    let candidate = directory(&same_path);
    let result = VerifiedWorkspaceRoot::pin(&candidate, &expected);
    assert!(matches!(result, Err(error) if error.kind() == io::ErrorKind::PermissionDenied));
    assert!(entries(&same_path).is_empty());
}

#[test]
fn stays_under_authorized_identity_when_ancestors_are_moved_while_staged() {
    let mut escaped = Vec::new();
    for (which, tail) in [
        ("workspace", "middle/parent/result.txt"),
        ("workspace/middle", "parent/result.txt"),
        ("workspace/middle/parent", "result.txt"),
    ] {
        let fixture = Fixture::new();
        let workspace = fixture.dir("workspace");
        let parent = fixture.dir("workspace/middle/parent");
        let outside = fixture.dir("outside");
        let root = pin(&workspace);
        let source = fixture.0.join(which);
        let moved = outside.join("relocated");
        let mut move_succeeded = false;
        let result = publish_missing_from(
            &root,
            Path::new("middle/parent/result.txt"),
            OnRead {
                before: Some(|| {
                    let delete_open = OpenOptions::new()
                        .access_mode(0x1_0000)
                        .share_mode(7)
                        .custom_flags(DIR_FLAGS)
                        .open(&source)
                        .map(|_| ());
                    let rename = fs::rename(&source, &moved);
                    eprintln!("{which}: DELETE-only open {delete_open:?}; move {rename:?}");
                    move_succeeded = rename.is_ok();
                }),
                bytes: b"confined",
                fail_at_end: false,
            },
        );
        let outside_result = fs::read(moved.join(tail));
        eprintln!("{which}: publish {result:?}; relocated bytes {outside_result:?}");
        if !move_succeeded {
            result.unwrap();
            assert_eq!(fs::read(parent.join("result.txt")).unwrap(), b"confined");
        } else if which == "workspace" {
            // Moving the root itself preserves the authorized directory identity.
            if result.is_ok() {
                assert_eq!(outside_result.unwrap(), b"confined");
            }
        } else if let Ok(bytes) = outside_result {
            escaped.push((which, result.is_ok(), bytes));
        } else {
            assert!(
                result.is_err(),
                "reported success after moving {which} away"
            );
        }
    }
    assert!(
        escaped.is_empty(),
        "publication escaped the authorized directory object: {escaped:?}"
    );
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn DeviceIoControl(
        handle: RawHandle,
        code: u32,
        input: *const c_void,
        input_size: u32,
        output: *mut c_void,
        output_size: u32,
        bytes_returned: *mut u32,
        overlapped: *mut c_void,
    ) -> i32;
}

fn junction(path: &Path, target: &Path, access: u32) -> io::Result<()> {
    let file = OpenOptions::new()
        .access_mode(access)
        .share_mode(7)
        .custom_flags(DIR_FLAGS)
        .open(path)?;
    let canonical = target.canonicalize()?;
    let target = canonical.to_str().unwrap().strip_prefix(r"\\?\").unwrap();
    assert!(target.starts_with("C:\\"));
    let substitute: Vec<_> = format!("\\??\\{target}").encode_utf16().collect();
    let print: Vec<_> = target.encode_utf16().collect();
    let sub_len = (substitute.len() * 2) as u16;
    let print_len = (print.len() * 2) as u16;
    let mut input = Vec::new();
    input.extend_from_slice(&0xa000_0003u32.to_le_bytes()); // IO_REPARSE_TAG_MOUNT_POINT
    for field in [
        8 + sub_len + print_len + 4,
        0,
        0,
        sub_len,
        sub_len + 2,
        print_len,
    ] {
        input.extend_from_slice(&field.to_le_bytes());
    }
    for unit in substitute.into_iter().chain([0]).chain(print).chain([0]) {
        input.extend_from_slice(&unit.to_le_bytes());
    }
    set_reparse(&file, 0x0009_00a4, &input) // FSCTL_SET_REPARSE_POINT
}

fn set_reparse(file: &File, code: u32, input: &[u8]) -> io::Result<()> {
    let mut written = 0;
    // SAFETY: Both callers build the required reparse buffer and the call is synchronous.
    let ok = unsafe {
        DeviceIoControl(
            file.as_raw_handle(),
            code,
            input.as_ptr().cast(),
            input.len() as u32,
            std::ptr::null_mut(),
            0,
            &mut written,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[test]
fn refuses_real_junction_as_parent_or_destination() {
    let fixture = Fixture::new();
    let workspace = fixture.dir("workspace");
    let outside = fixture.dir("outside");
    let junction_path = fixture.dir("workspace/junction");
    fs::write(outside.join("sentinel.txt"), b"outside").unwrap();
    junction(&junction_path, &outside, 2).unwrap();
    assert_eq!(
        fs::read(junction_path.join("sentinel.txt")).unwrap(),
        b"outside"
    );
    let root = pin(&workspace);
    let parent_error = publish_missing(&root, Path::new("junction/new.txt"), b"no").unwrap_err();
    eprintln!("junction as ancestor: {parent_error}");
    assert_eq!(parent_error.kind(), io::ErrorKind::InvalidData);
    let leaf_error = publish_missing(&root, Path::new("junction"), b"no").unwrap_err();
    eprintln!("junction as leaf: {leaf_error}");
    assert_eq!(leaf_error.kind(), io::ErrorKind::AlreadyExists);
    assert_eq!(entries(&workspace), ["junction"]);
    assert_eq!(entries(&outside), ["sentinel.txt"]);
    assert_eq!(fs::read(outside.join("sentinel.txt")).unwrap(), b"outside");
    fs::remove_dir(junction_path).unwrap();
}

#[test]
fn refuses_or_never_follows_a_junction_added_to_the_pinned_empty_root() {
    let fixture = Fixture::new();
    let workspace = fixture.dir("workspace");
    let outside = fixture.dir("outside");
    let root = pin(&workspace);
    // NTFS sharing does not necessarily restrict attribute-only handle access.
    let probe = junction(&workspace, &outside, 0x100); // FILE_WRITE_ATTRIBUTES
    eprintln!("in-place junction on pinned empty directory: {probe:?}");
    if probe.is_ok() {
        assert_eq!(
            publish_missing(&root, Path::new("new.txt"), b"no")
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        assert_ne!(
            fs::symlink_metadata(&workspace).unwrap().file_attributes() & 0x400,
            0
        );
        drop(root);
        fs::remove_dir(&workspace).unwrap();
    } else {
        assert_eq!(
            fs::symlink_metadata(&workspace).unwrap().file_attributes() & 0x400,
            0
        );
        publish_missing(&root, Path::new("new.txt"), b"confined").unwrap();
        assert_eq!(fs::read(workspace.join("new.txt")).unwrap(), b"confined");
    }
    assert!(entries(&outside).is_empty());
}

#[test]
fn rejects_in_place_junction_inserted_between_traversal_and_stage_create() {
    let fixture = Fixture::new();
    let workspace = fixture.dir("workspace");
    let parent = fixture.dir("workspace/parent");
    let outside = fixture.dir("outside");
    fs::write(outside.join("sentinel.txt"), b"outside").unwrap();
    let root = pin(&workspace);
    let error = probe_publish_after_traversal(&root, Path::new("parent/new.txt"), || {
        junction(&parent, &outside, 0x100)
            .expect("attribute-only writer can mutate the held empty parent");
        assert_eq!(fs::read(parent.join("sentinel.txt")).unwrap(), b"outside");
        Ok(OnRead {
            before: Some(|| assert_eq!(entries(&outside), ["sentinel.txt"])),
            bytes: b"never outside",
            fail_at_end: false,
        })
    })
    .unwrap_err();
    eprintln!("in-place junction between traversal and stage create: {error}");
    assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    assert_eq!(entries(&outside), ["sentinel.txt"]);
    let link = OpenOptions::new()
        .access_mode(0x100)
        .share_mode(7)
        .custom_flags(DIR_FLAGS)
        .open(&parent)
        .unwrap();
    let only_mount_tag_and_zero = [3, 0, 0, 0xa0, 0, 0, 0, 0];
    set_reparse(&link, 0x0009_00ac, &only_mount_tag_and_zero).unwrap(); // FSCTL_DELETE_REPARSE_POINT
    assert!(entries(&parent).is_empty());
}

#[test]
fn refuses_ambiguous_spellings_and_does_not_create_parent_directories() {
    let fixture = Fixture::new();
    let workspace = fixture.dir("workspace");
    let root = pin(&workspace);
    for path in [
        "../outside.txt",
        r"\root.txt",
        "a//b",
        "a/./b",
        "a/..",
        "a:stream",
        "a.",
        "aux.txt",
        "COM1",
        "a ",
        "a~1",
        ".EC-PUBLISH-test",
        "à.txt",
    ] {
        assert_eq!(
            publish_missing(&root, Path::new(path), b"no")
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidInput,
            "{path}"
        );
    }
    assert_eq!(
        publish_missing(&root, Path::new("absent/new.txt"), b"no")
            .unwrap_err()
            .kind(),
        io::ErrorKind::NotFound,
    );
    assert!(entries(&workspace).is_empty());
}
