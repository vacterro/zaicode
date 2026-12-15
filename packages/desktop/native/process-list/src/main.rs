// zaicode-process-list (T-852, X-2 §12 T818-W6): the Windows process table in one system call.
//
// Prints one line per process: "pid ppid ticks", ticks = the creation time as .NET UTC ticks. That is the
// format the PowerShell/CIM reader in packages/services prints, so the caller parses both the same way.
// Arguments, when given, are the only pids to print.
//
// NtQuerySystemInformation(SystemProcessInformation) is what the WMI provider reads too: every process with
// its parent and creation time, without opening any process, so protected and elevated processes are
// listed as CIM lists them. A process without a creation time (the idle process) is left out: with no
// creation time there is no identity, and the caller treats an unknown process as not proven.

#[cfg(not(all(windows, target_pointer_width = "64")))]
compile_error!("zaicode-process-list reads the 64-bit Windows process table layout");

use std::io::Write;

#[link(name = "ntdll")]
extern "system" {
    fn NtQuerySystemInformation(class: u32, buffer: *mut u8, length: u32, returned: *mut u32) -> i32;
}

const SYSTEM_PROCESS_INFORMATION: u32 = 5;
const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004_u32 as i32;
const FILETIME_TO_DOTNET_TICKS: u64 = 504_911_232_000_000_000;

// SYSTEM_PROCESS_INFORMATION, 64-bit layout: the only fields read.
const NEXT_ENTRY_OFFSET: usize = 0x00; // u32
const CREATE_TIME: usize = 0x20; // i64, FILETIME units (100 ns since 1601, UTC)
const UNIQUE_PROCESS_ID: usize = 0x50; // HANDLE
const INHERITED_FROM_UNIQUE_PROCESS_ID: usize = 0x58; // HANDLE

fn read_u32(buffer: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(buffer[at..at + 4].try_into().unwrap())
}

fn read_u64(buffer: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(buffer[at..at + 8].try_into().unwrap())
}

fn process_table() -> Option<Vec<u8>> {
    let mut size: u32 = 1 << 20;
    for _ in 0..8 {
        // Aligned for the structure: u64 storage.
        let mut storage = vec![0u64; (size as usize + 7) / 8];
        let mut returned: u32 = 0;
        let status = unsafe {
            NtQuerySystemInformation(SYSTEM_PROCESS_INFORMATION, storage.as_mut_ptr() as *mut u8, size, &mut returned)
        };
        if status == 0 {
            let bytes = unsafe { std::slice::from_raw_parts(storage.as_ptr() as *const u8, size as usize) };
            return Some(bytes[..(returned as usize).min(size as usize)].to_vec());
        }
        if status != STATUS_INFO_LENGTH_MISMATCH {
            return None;
        }
        // The table grows while it is read: ask for what it needed, with room for new processes.
        size = returned.max(size).saturating_mul(2);
    }
    None
}

fn main() {
    let only: Vec<u64> = std::env::args().skip(1).filter_map(|a| a.parse().ok()).collect();
    let Some(table) = process_table() else { std::process::exit(2) };
    let mut out = String::with_capacity(32 * 1024);
    let mut at = 0usize;
    while at + INHERITED_FROM_UNIQUE_PROCESS_ID + 8 <= table.len() {
        let pid = read_u64(&table, at + UNIQUE_PROCESS_ID);
        let created = read_u64(&table, at + CREATE_TIME);
        if pid != 0 && created != 0 && (only.is_empty() || only.contains(&pid)) {
            let parent = read_u64(&table, at + INHERITED_FROM_UNIQUE_PROCESS_ID);
            out.push_str(&format!("{} {} {}\n", pid, parent, created + FILETIME_TO_DOTNET_TICKS));
        }
        let next = read_u32(&table, at + NEXT_ENTRY_OFFSET) as usize;
        if next == 0 {
            break;
        }
        at += next;
    }
    if std::io::stdout().write_all(out.as_bytes()).is_err() {
        std::process::exit(3);
    }
}
