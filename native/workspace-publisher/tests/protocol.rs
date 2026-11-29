#![cfg(windows)]

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!(
                "publisher-pipe-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir(&path).unwrap();
        Self(path.canonicalize().unwrap())
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        assert_eq!(self.0.canonicalize().unwrap(), self.0);
        fs::remove_dir_all(&self.0).unwrap();
    }
}

struct Pipe {
    child: Child,
    input: Option<ChildStdin>,
    output: ChildStdout,
}

fn start(authority: &Path) -> Pipe {
    use std::os::windows::fs::OpenOptionsExt;
    let directory = fs::OpenOptions::new()
        .read(true)
        .custom_flags(0x02000000) // FILE_FLAG_BACKUP_SEMANTICS
        .open(authority)
        .unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_ec-workspace-publisher"))
        .stderr(Stdio::from(directory))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    Pipe {
        input: child.stdin.take(),
        output: child.stdout.take().unwrap(),
        child,
    }
}

impl Pipe {
    fn send(&mut self, bytes: &[u8]) {
        self.input.as_mut().unwrap().write_all(bytes).unwrap();
    }

    fn root(&mut self, root: &Path, registered_worktree: bool) -> u8 {
        let bytes = root.to_str().unwrap().as_bytes();
        self.send(b"ECP3");
        self.send(&[u8::from(registered_worktree)]);
        self.send(&(bytes.len() as u32).to_le_bytes());
        self.send(bytes);
        self.status()
    }

    fn status(&mut self) -> u8 {
        let mut status = [0];
        self.output.read_exact(&mut status).unwrap();
        eprintln!(
            "{}: helper status {}",
            std::thread::current().name().unwrap(),
            status[0]
        );
        status[0]
    }

    fn publish(&mut self, name: &str, text: &[u8]) -> u8 {
        self.send(&[1]);
        self.send(&(name.len() as u32).to_le_bytes());
        self.send(&(text.len() as u32).to_le_bytes());
        self.send(name.as_bytes());
        self.send(text);
        self.status()
    }

    fn eof(&mut self) {
        self.input.take();
    }

    fn finish(mut self) {
        // A terminal frame must close stdout even when the sender still owns stdin.
        let mut extra = Vec::new();
        self.output.read_to_end(&mut extra).unwrap();
        assert!(extra.is_empty());
        assert!(self.child.wait().unwrap().success());
    }
}

fn ready(root: &Path) -> Pipe {
    let mut pipe = start(root);
    assert_eq!(pipe.root(root, false), 0);
    pipe
}

fn entry_names(path: &Path) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(path)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort_unstable();
    names
}

#[test]
fn ready_requires_the_independently_selected_directory() {
    let fixture = Fixture::new();
    let other = fixture.0.join("other");
    fs::create_dir(&other).unwrap();
    let mut pipe = start(&fixture.0);
    assert_eq!(pipe.root(&other, true), 5);
    pipe.finish();
    assert!(entry_names(&other).is_empty());
}

#[test]
fn publishes_verbatim_utf8_under_existing_parents() {
    let fixture = Fixture::new();
    let workspace = fixture.0.join("project π");
    let parent = workspace.join("parent");
    fs::create_dir_all(&parent).unwrap();
    let dos_path = workspace.to_str().unwrap().strip_prefix(r"\\?\").unwrap();
    let mut pipe = ready(Path::new(dos_path));
    let content = "π\r\n🦀\n".repeat(2_000);
    assert_eq!(pipe.publish("parent/new.txt", content.as_bytes()), 1);
    pipe.finish();
    assert_eq!(
        fs::read(parent.join("new.txt")).unwrap(),
        content.as_bytes()
    );
    assert_eq!(entry_names(&parent), ["new.txt"]);
}

#[test]
fn reports_existing_files_without_overwriting_and_requires_existing_parents() {
    let fixture = Fixture::new();
    fs::write(fixture.0.join("empty.txt"), []).unwrap();
    fs::write(fixture.0.join("filled.txt"), b"original").unwrap();
    fs::create_dir(fixture.0.join("directory")).unwrap();
    for (name, status) in [
        ("empty.txt", 8),
        ("filled.txt", 9),
        ("directory", 10),
        ("absent/new.txt", 6),
    ] {
        let mut pipe = ready(&fixture.0);
        assert_eq!(pipe.publish(name, b"replacement"), status, "{name}");
        pipe.finish();
    }
    assert_eq!(fs::read(fixture.0.join("empty.txt")).unwrap(), b"");
    assert_eq!(fs::read(fixture.0.join("filled.txt")).unwrap(), b"original");
    assert_eq!(
        entry_names(&fixture.0),
        ["directory", "empty.txt", "filled.txt"]
    );
}

#[test]
fn pending_publication_follows_the_opened_root_not_its_former_name() {
    let fixture = Fixture::new();
    let original = fixture.0.join("workspace");
    let moved = fixture.0.join("moved");
    fs::create_dir(&original).unwrap();
    let mut pipe = ready(&original);
    fs::rename(&original, &moved).unwrap();
    fs::create_dir(&original).unwrap();
    assert_eq!(pipe.publish("result.txt", b"authorized"), 1);
    pipe.finish();
    assert_eq!(fs::read(moved.join("result.txt")).unwrap(), b"authorized");
    assert!(entry_names(&original).is_empty());
    eprintln!("continuity: moved root contains the complete payload, former pathname is empty");
}

#[test]
fn abort_and_clean_eof_leave_no_file() {
    let fixture = Fixture::new();
    let mut abort = ready(&fixture.0);
    abort.send(&[0]);
    assert_eq!(abort.status(), 2);
    abort.finish();
    let mut eof = ready(&fixture.0);
    eof.eof();
    eof.finish();
    let mut before_ready = start(&fixture.0);
    before_ready.eof();
    before_ready.finish();
    assert!(entry_names(&fixture.0).is_empty());
}

#[test]
fn rejects_bad_frames_and_text_without_staging() {
    let fixture = Fixture::new();
    let mut magic = start(&fixture.0);
    magic.send(b"ECP2");
    assert_eq!(magic.status(), 3);
    magic.finish();
    let mut policy = start(&fixture.0);
    policy.send(b"ECP3\x02");
    assert_eq!(policy.status(), 3);
    policy.finish();
    let mut root_len = start(&fixture.0);
    root_len.send(b"ECP3\x00");
    root_len.send(&131_069u32.to_le_bytes());
    assert_eq!(root_len.status(), 3);
    root_len.finish();
    let mut length = ready(&fixture.0);
    length.send(&[1]);
    length.send(&1u32.to_le_bytes());
    length.send(&48_001u32.to_le_bytes());
    assert_eq!(length.status(), 3);
    length.finish();
    let mut opcode = ready(&fixture.0);
    opcode.send(&[2]);
    assert_eq!(opcode.status(), 3);
    opcode.finish();
    let mut truncated = ready(&fixture.0);
    truncated.send(&[1, 1]);
    truncated.eof();
    assert_eq!(truncated.status(), 3);
    truncated.finish();
    let oversized_text = "🦀".repeat(8_001);
    for bytes in [b"\0".as_slice(), &[0xff], oversized_text.as_bytes()] {
        let mut pipe = ready(&fixture.0);
        assert_eq!(pipe.publish("new.txt", bytes), 3);
        pipe.finish();
    }
    let mut empty = ready(&fixture.0);
    assert_eq!(empty.publish("empty.txt", b""), 1);
    empty.finish();
    assert_eq!(fs::read(fixture.0.join("empty.txt")).unwrap(), b"");
    assert_eq!(entry_names(&fixture.0), ["empty.txt"]);
}

fn git(cwd: &Path, args: &[&str]) {
    let output = Command::new("git")
        .current_dir(cwd)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_COMMON_DIR")
        .env_remove("GIT_INDEX_FILE")
        .env("GIT_CONFIG_GLOBAL", "NUL")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .args([
            "-c",
            "user.name=Publisher Fixture",
            "-c",
            "user.email=publisher@example.invalid",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn only_the_selected_linked_worktree_root_can_start_a_worktree_scope() {
    let fixture = Fixture::new();
    git(&fixture.0, &["init", "--template=", "seed"]);
    git(
        &fixture.0.join("seed"),
        &["commit", "--allow-empty", "--no-gpg-sign", "-m", "seed"],
    );
    git(
        &fixture.0,
        &["clone", "--bare", "--template=", "seed", "storage"],
    );

    let bare = fixture.0.join("storage");
    git(&bare, &["worktree", "add", "--detach", "linked"]);
    let worktree = bare.join("linked");
    let notes = worktree.join("notes");
    fs::create_dir(&notes).unwrap();

    for (root, target, registered_worktree) in [
        (&bare, "refs/new.txt", false),
        (&bare, "linked/notes/new.txt", false),
        (&fixture.0, "storage/linked/notes/new.txt", false),
        (&notes, "new.txt", false),
        (&worktree, ".git", true),
        (&worktree, "notes/new.txt", false),
    ] {
        let mut pipe = start(root);
        assert_eq!(pipe.root(root, registered_worktree), 0);
        assert_eq!(pipe.publish(target, b"no"), 5, "{root:?}: {target}");
        pipe.finish();
    }
    assert!(entry_names(&notes).is_empty());
    assert!(!bare.join("refs/new.txt").exists());

    let mut allowed = start(&worktree);
    assert_eq!(allowed.root(&worktree, true), 0);
    assert_eq!(allowed.publish("notes/new.txt", b"yes"), 1);
    allowed.finish();
    assert_eq!(fs::read(notes.join("new.txt")).unwrap(), b"yes");
    assert_eq!(entry_names(&notes), ["new.txt"]);
}
