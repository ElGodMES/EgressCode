//! Handle-relative, missing-only publication on Windows local NTFS.
#![cfg(windows)]

use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::io::{self, Read};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, RawHandle};
use std::path::Path;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicU64, Ordering};

const FILE_LIST_DIRECTORY: u32 = 1;
const FILE_WRITE_DATA: u32 = 2;
const FILE_TRAVERSE: u32 = 0x20;
const FILE_READ_ATTRIBUTES: u32 = 0x80;
const DELETE: u32 = 0x1_0000;
const SYNCHRONIZE: u32 = 0x10_0000;
const DIRECTORY_ACCESS: u32 =
    FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
const SHARE_READ: u32 = 1;
const SHARE_WRITE: u32 = 2;
const SHARE_DELETE: u32 = 4;
const SHARE_ALL: u32 = SHARE_READ | SHARE_WRITE | SHARE_DELETE;
const DIRECTORY: u32 = 0x10;
const REPARSE_POINT: u32 = 0x400;
const BACKUP_SEMANTICS: u32 = 0x0200_0000;
const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_OPEN: u32 = 1;
const FILE_CREATE: u32 = 2;
const FILE_DIRECTORY_FILE: u32 = 1;
const FILE_NON_DIRECTORY_FILE: u32 = 0x40;
const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x20;
const OBJ_CASE_INSENSITIVE: u32 = 0x40;
const OBJ_DONT_REPARSE: u32 = 0x1000;
const FILE_RENAME_INFORMATION: u32 = 10;
const FILE_DISPOSITION_INFORMATION: u32 = 13;
const FILE_ATTRIBUTE_TAG_INFO: u32 = 9;
const FILE_ID_INFO: u32 = 18;
const VOLUME_NAME_DOS: u32 = 0;
const VOLUME_NAME_GUID: u32 = 1;
const FILE_NAME_OPENED: u32 = 8;
const DRIVE_FIXED: u32 = 3;
const STAGE_PREFIX: &str = ".ec-publish-";
const MAX_COMPONENT: usize = 255;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[repr(C)]
struct FileId {
    volume_serial: u64,
    id: [u8; 16],
}

#[repr(C)]
struct FileIdDescriptor {
    size: u32,
    id_type: u32,
    id: [u64; 2],
}

#[repr(C)]
struct UnicodeString {
    length: u16,
    maximum_length: u16,
    buffer: *const u16,
}

#[repr(C)]
struct ObjectAttributes {
    length: u32,
    root_directory: RawHandle,
    object_name: *const UnicodeString,
    attributes: u32,
    security_descriptor: *const c_void,
    security_qos: *const c_void,
}

#[repr(C)]
#[derive(Default)]
struct IoStatus {
    // NTSTATUS/PVOID union followed by ULONG_PTR.
    status: usize,
    information: usize,
}

#[repr(C)]
struct RenameInfo {
    replace_or_flags: u32,
    root_directory: RawHandle,
    name_bytes: u32,
    name: [u16; MAX_COMPONENT],
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn OpenFileById(
        volume_hint: RawHandle,
        id: *const FileIdDescriptor,
        access: u32,
        share: u32,
        security_attributes: *const c_void,
        flags: u32,
    ) -> RawHandle;
    fn GetFileInformationByHandleEx(
        file: RawHandle,
        class: u32,
        info: *mut c_void,
        size: u32,
    ) -> i32;
    fn GetVolumeInformationByHandleW(
        file: RawHandle,
        label: *mut u16,
        label_len: u32,
        serial: *mut u32,
        maximum_component: *mut u32,
        flags: *mut u32,
        fs_name: *mut u16,
        fs_len: u32,
    ) -> i32;
    fn GetFinalPathNameByHandleW(file: RawHandle, path: *mut u16, path_len: u32, flags: u32)
    -> u32;
    fn GetDriveTypeW(root: *const u16) -> u32;
}

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtCreateFile(
        file: *mut RawHandle,
        access: u32,
        attrs: *const ObjectAttributes,
        status: *mut IoStatus,
        allocation: *const i64,
        file_attributes: u32,
        share: u32,
        disposition: u32,
        options: u32,
        ea: *const c_void,
        ea_len: u32,
    ) -> i32;
    fn NtSetInformationFile(
        file: RawHandle,
        status: *mut IoStatus,
        data: *const c_void,
        len: u32,
        class: u32,
    ) -> i32;
    fn RtlNtStatusToDosError(status: i32) -> u32;
}

fn nt_result(status: i32, operation: &'static str) -> io::Result<()> {
    match status as u32 {
        0 => Ok(()),
        0xc000_0035 => Err(io::Error::new(io::ErrorKind::AlreadyExists, operation)),
        0xc000_0280 | 0xc000_050b => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{operation}: reparse refused (NTSTATUS {status:#010x})"),
        )),
        _ => {
            // SAFETY: The API converts an NTSTATUS value and takes no pointers.
            let win32 =
                io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(status) } as i32);
            Err(io::Error::new(
                win32.kind(),
                format!("{operation}: NTSTATUS {status:#010x}: {win32}"),
            ))
        }
    }
}

fn plain_directory(directory: &File) -> io::Result<()> {
    let mut attributes_and_tag = [0u32; 2];
    // SAFETY: FILE_ATTRIBUTE_TAG_INFO consists of two DWORDs and the file is borrowed.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            directory.as_raw_handle(),
            FILE_ATTRIBUTE_TAG_INFO,
            attributes_and_tag.as_mut_ptr().cast(),
            size_of_val(&attributes_and_tag) as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    if attributes_and_tag[0] & (DIRECTORY | REPARSE_POINT) != DIRECTORY {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "not a plain directory",
        ));
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
pub struct RootIdentity {
    volume_guid: String,
    file_id: FileId,
}

impl RootIdentity {
    /// The caller, not the publisher, establishes that this already-open object is authorized.
    pub fn from_authorized_handle(directory: &File) -> io::Result<Self> {
        let handle = directory.as_raw_handle();
        let mut path = vec![0u16; 32768];
        // SAFETY: All output buffers below are writable for the specified lengths.
        let length = unsafe {
            GetFinalPathNameByHandleW(
                handle,
                path.as_mut_ptr(),
                path.len() as u32,
                VOLUME_NAME_GUID | FILE_NAME_OPENED,
            )
        } as usize;
        if length == 0 || length >= path.len() {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "no local volume GUID",
            ));
        }
        let final_path = String::from_utf16_lossy(&path[..length]);
        let volume_guid = final_path
            .strip_prefix(r"\\?\Volume{")
            .and_then(|rest| rest.split_once("}\\"))
            .map(|(guid, _)| guid)
            .filter(|guid| guid.len() == 36)
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::Unsupported, "not a local volume GUID path")
            })?;
        let volume_root: Vec<u16> = format!("\\\\?\\Volume{{{volume_guid}}}\\\0")
            .encode_utf16()
            .collect();
        let mut fs_name = [0u16; 32];
        // SAFETY: The volume root string is NUL-terminated. Optional outputs are null.
        let fixed_ntfs = unsafe {
            GetDriveTypeW(volume_root.as_ptr()) == DRIVE_FIXED
                && GetVolumeInformationByHandleW(
                    handle,
                    null_mut(),
                    0,
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    fs_name.as_mut_ptr(),
                    fs_name.len() as u32,
                ) != 0
        } && fs_name[..5] == [78, 84, 70, 83, 0]; // NTFS
        if !fixed_ntfs {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "not a fixed local NTFS volume",
            ));
        }
        plain_directory(directory)?;
        let mut file_id = FileId::default();
        // SAFETY: FileId has the FILE_ID_INFO layout and the object is still open.
        if unsafe {
            GetFileInformationByHandleEx(
                handle,
                FILE_ID_INFO,
                (&mut file_id as *mut FileId).cast(),
                size_of::<FileId>() as u32,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            volume_guid: volume_guid.to_ascii_lowercase(),
            file_id,
        })
    }
}

pub struct VerifiedWorkspaceRoot(File);

impl VerifiedWorkspaceRoot {
    pub fn pin(candidate: &File, expected: &RootIdentity) -> io::Result<Self> {
        let verify = |dir| {
            if &RootIdentity::from_authorized_handle(dir)? != expected {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "root identity changed",
                ));
            }
            Ok(())
        };
        verify(candidate)?;
        let id = &expected.file_id.id;
        if id[8..] != [0; 8] {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "not a 64-bit NTFS file ID",
            ));
        }
        let descriptor = FileIdDescriptor {
            size: size_of::<FileIdDescriptor>() as u32,
            id_type: 0, // FileIdType
            id: [u64::from_le_bytes(id[..8].try_into().unwrap()), 0],
        };
        // SAFETY: The checked volume hint stays open, and the descriptor supplies the NTFS file ID.
        let handle = unsafe {
            OpenFileById(
                candidate.as_raw_handle(),
                &descriptor,
                DIRECTORY_ACCESS,
                SHARE_READ,
                null(),
                BACKUP_SEMANTICS | OPEN_REPARSE_POINT,
            )
        };
        if handle == (-1isize) as RawHandle {
            let error = io::Error::last_os_error();
            return Err(io::Error::new(
                error.kind(),
                format!("OpenFileById: {error}"),
            ));
        }
        // SAFETY: OpenFileById succeeded and this is the only owner of its result.
        let pinned = unsafe { File::from_raw_handle(handle) };
        verify(&pinned)?;
        Ok(Self(pinned))
    }
}

/// The private caller must choose this spelling from its authenticated writable roots.
/// Beneath a bare repository it must independently authorize the exact linked worktree root.
pub struct PendingWorkspaceRoot {
    root: VerifiedWorkspaceRoot,
    parent_is_git: bool,
}

impl PendingWorkspaceRoot {
    pub fn open(root: &str, authority: &File, registered_worktree: bool) -> io::Result<Self> {
        let expected = RootIdentity::from_authorized_handle(authority)?;
        let root = root.strip_prefix(r"\\?\").unwrap_or(root);
        let Some((drive, suffix)) = root.split_at_checked(3) else {
            return Err(unsupported_root());
        };
        let [letter, b':', b'\\'] = *drive.as_bytes() else {
            return Err(unsupported_root());
        };
        if !letter.is_ascii_alphabetic() || root.encode_utf16().count() > 32_767 {
            return Err(unsupported_root());
        }
        let components: Vec<_> = if suffix.is_empty() {
            Vec::new()
        } else {
            suffix.split('\\').collect()
        };
        if components.len() > 256 || components.iter().any(|name| !valid_root_component(name)) {
            return Err(unsupported_root());
        }
        if components.iter().any(|name| git_metadata_name(name)) {
            return Err(git_denied());
        }
        let drive = format!(r"\\?\{}:\", letter.to_ascii_uppercase() as char);
        let drive_type_path: Vec<u16> = drive[4..].encode_utf16().chain([0]).collect();
        // SAFETY: GetDriveTypeW receives a NUL-terminated DOS drive root.
        if unsafe { GetDriveTypeW(drive_type_path.as_ptr()) } != DRIVE_FIXED {
            return Err(unsupported_root());
        }
        let volume = OpenOptions::new()
            .access_mode(DIRECTORY_ACCESS)
            .share_mode(SHARE_ALL)
            .custom_flags(BACKUP_SEMANTICS | OPEN_REPARSE_POINT)
            .open(&drive)?;
        RootIdentity::from_authorized_handle(&volume)?;
        require_dos_spelling(&volume, &drive)?;
        let mut opened = vec![volume];
        let mut parent_is_git = false;
        for (index, name) in components.iter().enumerate() {
            let parent = opened.last().unwrap();
            plain_directory(parent)?;
            parent_is_git = parent_is_git || is_git_directory(parent)?;
            let share = if index + 1 == components.len() {
                SHARE_ALL
            } else {
                SHARE_READ | SHARE_WRITE
            };
            opened.push(open_one(
                parent,
                name,
                DIRECTORY_ACCESS,
                share,
                FILE_OPEN,
                FILE_DIRECTORY_FILE,
            )?);
        }
        let directory = opened.pop().unwrap();
        if RootIdentity::from_authorized_handle(&directory)? != expected {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "root identity changed",
            ));
        }
        require_dos_spelling(&directory, &format!("{drive}{suffix}"))?;
        if registered_worktree
            && parent_is_git
            && !is_git_directory(&directory)?
            && has_plain_git_file(&directory)?
        {
            parent_is_git = false;
        }
        Ok(Self {
            root: VerifiedWorkspaceRoot(directory),
            parent_is_git,
        })
    }

    pub fn publish(self, relative_path: &Path, contents: &[u8]) -> io::Result<PublishOutcome> {
        publish_with_policy(
            &self.root,
            relative_path,
            || Ok(contents),
            Some(self.parent_is_git),
        )
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum PublishOutcome {
    Published,
    ExistsEmpty,
    ExistsNonempty,
    ExistsUnknown,
}

fn unsupported_root() -> io::Error {
    io::Error::new(
        io::ErrorKind::Unsupported,
        "root is not an exact local DOS directory path",
    )
}

fn valid_root_component(name: &str) -> bool {
    !name.is_empty()
        && name.encode_utf16().count() <= MAX_COMPONENT
        && !name.ends_with([' ', '.'])
        && !name.chars().any(|ch| {
            ch.is_control() || matches!(ch, '/' | ':' | '<' | '>' | '"' | '|' | '?' | '*')
        })
}

fn require_dos_spelling(directory: &File, expected: &str) -> io::Result<()> {
    let mut path = vec![0u16; 32768];
    // SAFETY: The output buffer is writable and the directory remains open.
    let length = unsafe {
        GetFinalPathNameByHandleW(
            directory.as_raw_handle(),
            path.as_mut_ptr(),
            path.len() as u32,
            VOLUME_NAME_DOS,
        )
    } as usize;
    if length == 0
        || length >= path.len()
        || !path[..length].iter().copied().eq(expected.encode_utf16())
    {
        return Err(unsupported_root());
    }
    Ok(())
}

fn git_metadata_name(name: &str) -> bool {
    name.eq_ignore_ascii_case(".git") || name.eq_ignore_ascii_case("git~1")
}

fn git_denied() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "Git metadata is protected")
}

fn git_marker(directory: &File, name: &str) -> io::Result<Option<std::fs::Metadata>> {
    match open_one(
        directory,
        name,
        FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        SHARE_ALL,
        FILE_OPEN,
        OPEN_REPARSE_POINT,
    ) {
        Ok(file) => file.metadata().map(Some),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn is_git_directory(directory: &File) -> io::Result<bool> {
    Ok(git_marker(directory, "HEAD")?.is_some()
        && (git_marker(directory, "commondir")?.is_some()
            || (git_marker(directory, "objects")?.is_some()
                && git_marker(directory, "refs")?.is_some())))
}

fn has_plain_git_file(directory: &File) -> io::Result<bool> {
    Ok(git_marker(directory, ".git")?
        .is_some_and(|entry| entry.is_file() && entry.file_attributes() & REPARSE_POINT == 0))
}

fn verify_git_policy(directories: &[&File], inherited: bool) -> io::Result<()> {
    if inherited {
        return Err(git_denied());
    }
    for directory in directories {
        if is_git_directory(directory)? {
            return Err(git_denied());
        }
    }
    Ok(())
}

fn existing_outcome(parent: &File, leaf: &str) -> Option<PublishOutcome> {
    let file = open_one(
        parent,
        leaf,
        FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        SHARE_READ,
        FILE_OPEN,
        OPEN_REPARSE_POINT,
    )
    .ok()?;
    let metadata = file.metadata().ok()?;
    Some(
        if !metadata.is_file() || metadata.file_attributes() & REPARSE_POINT != 0 {
            PublishOutcome::ExistsUnknown
        } else if metadata.len() == 0 {
            PublishOutcome::ExistsEmpty
        } else {
            PublishOutcome::ExistsNonempty
        },
    )
}

pub fn publish_missing(
    root: &VerifiedWorkspaceRoot,
    relative_path: &Path,
    contents: &[u8],
) -> io::Result<()> {
    publish_missing_from(root, relative_path, contents)
}

fn bad_path() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "unsupported relative path")
}

fn literal_components(path: &Path) -> io::Result<Vec<&str>> {
    let path = path.to_str().ok_or_else(bad_path)?;
    path.split(['/', '\\'])
        .map(|component| {
            let lower = component.to_ascii_lowercase();
            let stem = lower.split('.').next().unwrap_or_default();
            let dos_device = matches!(stem, "con" | "prn" | "aux" | "nul")
                || (stem.len() == 4
                    && (stem.starts_with("com") || stem.starts_with("lpt"))
                    && stem.as_bytes()[3].is_ascii_digit());
            if component.is_empty()
                || component.len() > MAX_COMPONENT
                || component.ends_with('.')
                || !component
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
                || lower.starts_with(STAGE_PREFIX)
                || dos_device
            {
                return Err(bad_path());
            }
            Ok(component)
        })
        .collect()
}

fn open_one(
    parent: &File,
    name: &str,
    access: u32,
    share: u32,
    disposition: u32,
    options: u32,
) -> io::Result<File> {
    let name: Vec<u16> = name.encode_utf16().collect();
    let bytes = size_of_val(name.as_slice()) as u16;
    let unicode = UnicodeString {
        length: bytes,
        maximum_length: bytes,
        buffer: name.as_ptr(),
    };
    let attrs = ObjectAttributes {
        length: size_of::<ObjectAttributes>() as u32,
        root_directory: parent.as_raw_handle(),
        object_name: &unicode,
        attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
        security_descriptor: null(),
        security_qos: null(),
    };
    let mut handle = null_mut();
    let mut status = IoStatus::default();
    // SAFETY: All structs have NT ABI layout and borrow buffers/handles for synchronous I/O.
    let result = unsafe {
        NtCreateFile(
            &mut handle,
            access,
            &attrs,
            &mut status,
            null(),
            0,
            share,
            disposition,
            options | FILE_SYNCHRONOUS_IO_NONALERT,
            null(),
            0,
        )
    };
    nt_result(result, "NtCreateFile")?;
    // SAFETY: Success returns a new owned handle.
    Ok(unsafe { File::from_raw_handle(handle) })
}

fn set_info<T>(file: &File, class: u32, data: &T, operation: &'static str) -> io::Result<()> {
    let mut status = IoStatus::default();
    // SAFETY: The two callers supply the class-specific layout. File I/O is synchronous.
    let result = unsafe {
        NtSetInformationFile(
            file.as_raw_handle(),
            &mut status,
            (data as *const T).cast(),
            size_of::<T>() as u32,
            class,
        )
    };
    nt_result(result, operation)
}

struct Stage(Option<File>);

impl Stage {
    fn create(parent: &File) -> io::Result<Self> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        for _ in 0..16 {
            let serial = NEXT.fetch_add(1, Ordering::Relaxed);
            let name = format!("{STAGE_PREFIX}{:08x}-{serial:016x}.tmp", std::process::id());
            match open_one(
                parent,
                &name,
                FILE_WRITE_DATA | DELETE | SYNCHRONIZE,
                0,
                FILE_CREATE,
                FILE_NON_DIRECTORY_FILE,
            ) {
                Ok(file) => return Ok(Self(Some(file))),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "staging namespace busy",
        ))
    }

    fn cleanup(&mut self) -> io::Result<()> {
        if let Some(file) = self.0.take() {
            set_info(
                &file,
                FILE_DISPOSITION_INFORMATION,
                &1u8,
                "remove staging file",
            )?;
        }
        Ok(())
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        let _ = self.cleanup(); // Best effort during unwinding, not crash recovery.
    }
}

/// Parents must already exist. Ordinary staging file names are reserved and visible;
/// the destination name is linked only after all bytes have been written and flushed.
pub fn publish_missing_from(
    root: &VerifiedWorkspaceRoot,
    relative_path: &Path,
    reader: impl Read,
) -> io::Result<()> {
    probe_publish_after_traversal(root, relative_path, || Ok(reader))
}

/// Proof seam for deterministic, synthetic namespace changes after the directory opens.
#[doc(hidden)]
pub fn probe_publish_after_traversal<R: Read>(
    root: &VerifiedWorkspaceRoot,
    relative_path: &Path,
    prepare: impl FnOnce() -> io::Result<R>,
) -> io::Result<()> {
    publish_with_policy(root, relative_path, prepare, None).map(|_| ())
}

fn publish_with_policy<R: Read>(
    root: &VerifiedWorkspaceRoot,
    relative_path: &Path,
    prepare: impl FnOnce() -> io::Result<R>,
    parent_is_git: Option<bool>,
) -> io::Result<PublishOutcome> {
    let components = literal_components(relative_path)?;
    if parent_is_git.is_some() && components.iter().any(|name| git_metadata_name(name)) {
        return Err(git_denied());
    }
    let (leaf, parents) = components.split_last().ok_or_else(bad_path)?;
    let mut held = vec![&root.0];
    let mut opened = Vec::with_capacity(parents.len());
    plain_directory(&root.0)?;
    for component in parents {
        let parent = opened.last().unwrap_or(&root.0);
        let child = open_one(
            parent,
            component,
            DIRECTORY_ACCESS,
            SHARE_READ,
            FILE_OPEN,
            FILE_DIRECTORY_FILE,
        )?;
        plain_directory(&child)?;
        opened.push(child);
    }
    held.extend(opened.iter());
    let parent = held.last().unwrap();
    if let Some(protected) = parent_is_git {
        verify_git_policy(&held, protected)?;
        if let Some(existing) = existing_outcome(parent, leaf) {
            return Ok(existing);
        }
    }
    let mut reader = prepare()?;
    let mut stage = Stage::create(parent).map_err(|error| {
        if parent_is_git.is_some() && error.kind() == io::ErrorKind::AlreadyExists {
            io::Error::other(error)
        } else {
            error
        }
    })?;
    let result = (|| {
        let file = stage.0.as_mut().unwrap();
        io::copy(&mut reader, file)?;
        file.sync_all()?;
        for directory in &held {
            plain_directory(directory)?;
        }
        if let Some(protected) = parent_is_git {
            verify_git_policy(&held, protected)?;
        }
        // A bare name with a null RootDirectory renames within the open file's own directory.
        let mut rename = RenameInfo {
            replace_or_flags: 0,
            root_directory: null_mut(),
            name_bytes: (leaf.len() * 2) as u32,
            name: [0; MAX_COMPONENT],
        };
        for (slot, byte) in rename.name.iter_mut().zip(leaf.bytes()) {
            *slot = u16::from(byte);
        }
        set_info(
            file,
            FILE_RENAME_INFORMATION,
            &rename,
            "publish without replacement",
        )
    })();
    match result {
        Ok(()) => {
            drop(stage.0.take());
            Ok(PublishOutcome::Published)
        }
        Err(error) => match stage.cleanup() {
            // The collision proves existence, not which object or length was present.
            Ok(()) if parent_is_git.is_some() && error.kind() == io::ErrorKind::AlreadyExists => {
                Ok(PublishOutcome::ExistsUnknown)
            }
            Ok(()) => Err(error),
            Err(cleanup) => Err(io::Error::other(format!(
                "{error}; staging cleanup failed: {cleanup}"
            ))),
        },
    }
}
