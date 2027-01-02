//! Verifies the privileges left by setpriv before it replaces itself with one
//! of the guest's fixed programs, or watches the memory itself.

use std::fs::{File, Permissions};
use std::io::{self, Read};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, ExitCode, Stdio};

use rustix::process::{DumpableBehavior, set_dumpable_behavior};
use supervisor::{browse, bus, memory, receipt, screen, share};

const GUEST: &str = "10001";
const INSTALLER: &str = "10002";
/// A user of its own, so that nothing beside Chrome can change what it reports.
const WATCHER: &str = "10004";
const MAX_STATUS: usize = 64 << 10;
const SUPERVISOR: &str = "/opt/lustret/supervisor";
const PATEAT: &str = "/opt/lustret/pateat";
const FILES: &str = "/opt/lustret/files";
const DESK: &str = "/opt/lustret/selkies";

/// Selkies shows the whole screen of the supervisor's X server. Sites in Chrome
/// may reach its port, so it needs passwords that only the runtime knows. Other
/// programs of the guest can read the arguments of every process. They could also
/// read its environment, but Linux refuses that for a program whose file they may
/// run and not read. The image installs Selkies that way.
#[rustfmt::skip]
const DESK_ARGUMENTS: [&str; 28] = [
    "--public", "--port", "8082",
    // The screen keeps the size that sites have seen.
    "--manual-width", "1920", "--manual-height", "1080", "--framerate", "10,8-30",
    "--use-cpu", "true", "--audio-enabled", "false", "--microphone-enabled", "false",
    "--webcam-enabled", "false", "--gamepad-enabled", "false", "--printing-enabled", "false",
    "--enable-sharing", "false",
    // Without a page that acts, Selkies cancels a file dialog at once.
    "--file-transfers", "upload,download", "--file-dialogs", "true",
    "--file-manager-path",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Program {
    Supervisor,
    Browse,
    Files,
    Desk,
    Pateat,
}

impl Program {
    fn chosen(arguments: &[String]) -> Option<Self> {
        let (name, rest) = arguments.split_first()?;
        match name.as_str() {
            "supervisor" if rest.is_empty() => Some(Self::Supervisor),
            "browse" if rest.is_empty() => Some(Self::Browse),
            "files" if rest.is_empty() => Some(Self::Files),
            "desk" if rest.is_empty() => Some(Self::Desk),
            "pateat" if receipt::parse(rest).is_some() => Some(Self::Pateat),
            _ => None,
        }
    }

    fn path(self) -> &'static str {
        match self {
            Self::Supervisor => SUPERVISOR,
            Self::Browse => browse::PROGRAM,
            Self::Files => FILES,
            Self::Desk => DESK,
            Self::Pateat => PATEAT,
        }
    }

    fn user(self) -> &'static str {
        if self == Self::Pateat {
            INSTALLER
        } else {
            GUEST
        }
    }
}

/// Linux reports real, effective, saved and filesystem IDs, and each capability
/// mask as a 64-bit hexadecimal value. Require each field once.
fn valid_status(raw: &[u8], id: &str) -> bool {
    let plain = !raw.iter().any(|byte| matches!(byte, 0 | b'\r'));
    let Some(lines) = raw
        .strip_suffix(b"\n")
        .filter(|_| plain && raw.len() <= MAX_STATUS)
    else {
        return false;
    };
    if ![GUEST, INSTALLER, WATCHER].contains(&id) {
        return false;
    }
    let ids = [id; 4];
    let zero = ["0000000000000000"];
    let mut required: Vec<(&str, &[&str])> = vec![
        ("Uid", &ids),
        ("Gid", &ids),
        ("Groups", &[]),
        ("NoNewPrivs", &["1"]),
        ("CapInh", &zero),
        ("CapPrm", &zero),
        ("CapEff", &zero),
        ("CapBnd", &zero),
        ("CapAmb", &zero),
    ];
    let mut names = Vec::new();
    for line in lines.split(|byte| *byte == b'\n') {
        let mut parts = line.splitn(2, |byte| *byte == b':');
        let (Some(key), Some(value)) = (parts.next(), parts.next()) else {
            return false;
        };
        if key.is_empty() || key.trim_ascii() != key || names.contains(&key) {
            return false;
        }
        if let Some(found) = required.iter().position(|(name, _)| name.as_bytes() == key) {
            let (_, want) = required.swap_remove(found);
            let fields = value.split(|byte| matches!(byte, b' ' | b'\t'));
            let fields = fields.filter(|field| !field.is_empty());
            if !fields.eq(want.iter().map(|text| text.as_bytes())) {
                return false;
            }
            names.push(key);
        }
    }
    required.is_empty()
}

fn admitted(id: &str) -> bool {
    let mut raw = Vec::new();
    let read = File::open("/proc/self/status")
        .and_then(|file| file.take(MAX_STATUS as u64 + 1).read_to_end(&mut raw));
    read.is_ok() && valid_status(&raw, id)
}

/// The two passwords for Selkies, each in the form of a digest and on a line of its
/// own. The second one only lets a page look.
fn passwords(mut input: impl Read) -> Option<[String; 2]> {
    const SIZE: usize = 2 * 65;
    let mut text = String::new();
    let limit = SIZE as u64 + 1;
    input.by_ref().take(limit).read_to_string(&mut text).ok()?;
    let (act, look) = text.strip_suffix('\n')?.split_once('\n')?;
    let valid = receipt::is_digest(act) && receipt::is_digest(look) && act != look;
    valid.then(|| [act, look].map(str::to_owned))
}

/// Returns only if the program did not start.
fn launch(program: Program, arguments: &[String]) -> Option<()> {
    let mut command = Command::new(program.path());
    command
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LANG", "C.UTF-8");
    match program {
        Program::Supervisor | Program::Files => {}
        Program::Desk => {
            // The file of this program can be read, so Linux would let other
            // programs of the guest take its input and memory. Refuse that before
            // the passwords are read. Only the moment until here is left.
            set_dumpable_behavior(DumpableBehavior::NotDumpable).ok()?;
            let [act, look] = passwords(io::stdin().lock())?;
            command.stdin(Stdio::null());
            // Selkies deletes what an earlier one left here. A site can still need
            // a file that the owner chose then.
            let own = tempfile::Builder::new()
                .prefix("lustret-desk-")
                .permissions(Permissions::from_mode(0o700))
                .tempdir_in("/tmp")
                .ok()?
                .keep();
            command.args(DESK_ARGUMENTS).arg(share::OUTPUT);
            command
                .env(bus::VARIABLE, bus::ADDRESS)
                .env("DISPLAY", screen::DISPLAY)
                .env("HOME", &own)
                .env("XDG_RUNTIME_DIR", &own)
                .env("SELKIES_BASIC_AUTH_USER", "lustret")
                .env("SELKIES_BASIC_AUTH_PASSWORD", act)
                .env("SELKIES_BASIC_AUTH_VIEWONLY_PASSWORD", look);
        }
        Program::Browse => {
            // The relay belongs to the supervisor. This process only talks to it.
            let id = browse::extension().filter(|_| Path::new(browse::STATE).exists())?;
            command.args(["mcp", "--tools", "execute"]);
            command.env_clear().envs(browse::environment(&id));
        }
        Program::Pateat => {
            command.args(arguments.get(1..)?);
        }
    }
    let _ = command.exec();
    None
}

fn main() -> ExitCode {
    let arguments: Result<Vec<_>, _> = std::env::args_os()
        .skip(1)
        .map(std::ffi::OsString::into_string)
        .collect();
    let Ok(arguments) = arguments else {
        return ExitCode::from(2);
    };
    if arguments == ["memory"] && admitted(WATCHER) {
        let watched = memory::watch(io::stdin(), io::stdout());
        return ExitCode::from(u8::from(watched.is_err()));
    }
    if let Some(program) = Program::chosen(&arguments)
        && admitted(program.user())
    {
        launch(program, &arguments);
    }
    ExitCode::from(2)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Synthetic text only. Never inspect or change the test's own privileges.
    fn status_of(id: &str) -> String {
        let ids = [id; 4].join("\t");
        let zero = "0000000000000000";
        format!(
            "Uid:\t{ids}\nGid:\t{ids}\nGroups:\t\nCapInh:\t{zero}\nCapPrm:\t{zero}\n\
             CapEff:\t{zero}\nCapBnd:\t{zero}\nCapAmb:\t{zero}\nNoNewPrivs:\t1\n"
        )
    }

    fn valid(status: &str, id: &str) -> bool {
        valid_status(status.as_bytes(), id)
    }

    #[test]
    fn admits_only_the_exact_role() {
        for id in [GUEST, INSTALLER, WATCHER] {
            let status = format!("Name:\trole\nUmask:\t0022\n{}Seccomp:\t2\n", status_of(id));
            assert!(valid(&status, id));
            for key in ["Uid", "Gid"] {
                for column in 0..4 {
                    let mut fields = [id; 4];
                    fields[column] = "0";
                    let line = |fields: [&str; 4]| format!("{key}:\t{}\n", fields.join("\t"));
                    let changed = status.replacen(&line([id; 4]), &line(fields), 1);
                    assert_ne!(changed, status);
                    assert!(!valid(&changed, id), "{key} {column}");
                }
            }
        }
        for (is, want) in [
            ("10001", "10002"),
            ("10002", "10001"),
            ("0", "0"),
            ("10003", "10003"),
            ("10001", "10004"),
        ] {
            assert!(!valid(&status_of(is), want), "{is} as {want}");
        }
    }

    #[test]
    fn requires_each_field_once() {
        let status = status_of(GUEST);
        for line in status.split_inclusive('\n') {
            let (key, _) = line.split_once(':').unwrap();
            for replacement in [
                String::new(),
                line.repeat(2),
                format!("{key}:\t0\n{line}"),
                format!(" {line}"),
                line.replacen(':', " :", 1),
                format!("Other:\t{line}"),
            ] {
                assert!(
                    !valid(&status.replacen(line, &replacement, 1), GUEST),
                    "{replacement:?}"
                );
            }
            let invalid: &[&str] = match key {
                "Uid" | "Gid" => &[
                    "",
                    "10001 10001 10001",
                    "10001 10001 10001 10001 10001",
                    "10001 10001 10001 010001",
                    "10001 10001 10001 +10001",
                ],
                "Groups" => &["0", "10001", "10001 10002", "-", "\u{a0}"],
                "NoNewPrivs" => &["", "0", "2", "01", "1 1"],
                _ => &[
                    "",
                    "0",
                    "000000000000000",
                    "00000000000000000",
                    "0000000000000001",
                    "8000000000000000",
                    "000000000000000g",
                    "0000000000000000 0",
                ],
            };
            for value in invalid {
                let changed = status.replacen(line, &format!("{key}:\t{value}\n"), 1);
                assert!(!valid(&changed, GUEST), "{key} {value:?}");
            }
        }
    }

    #[test]
    fn bounds_the_status() {
        let status = status_of(INSTALLER);
        let filler = "x".repeat(MAX_STATUS - status.len() - "Extra:\t\n".len());
        assert!(valid(&format!("{status}Extra:\t{filler}\n"), INSTALLER));
        for raw in [
            String::new(),
            status.trim_end().to_owned(),
            format!("Name:\tx\0y\n{status}"),
            format!("{status}Name:\tx\r\n"),
            format!("{status}Extra:\tx{filler}\n"),
        ] {
            assert!(!valid(&raw, INSTALLER), "{} bytes", raw.len());
        }
    }

    fn chosen(arguments: &[&str]) -> Option<(&'static str, &'static str)> {
        let arguments: Vec<_> = arguments.iter().map(|&text| text.to_owned()).collect();
        Program::chosen(&arguments).map(|program| (program.path(), program.user()))
    }

    #[test]
    fn starts_only_fixed_programs() {
        let id = &"abcdefghijklmnop".repeat(2);
        let sum = &"0123456789abcdef".repeat(4);
        for (arguments, path, user) in [
            (&["supervisor"][..], SUPERVISOR, GUEST),
            (&["browse"], "/opt/lustret/browse", GUEST),
            (&["files"], FILES, GUEST),
            (
                &["pateat", "check", "0.0.1", id, sum, "1"],
                PATEAT,
                INSTALLER,
            ),
            (
                &[
                    "pateat",
                    "install",
                    "65535.65535.65535",
                    id,
                    sum,
                    "26214400",
                ],
                PATEAT,
                INSTALLER,
            ),
            (&["desk"], DESK, GUEST),
        ] {
            assert_eq!(chosen(arguments), Some((path, user)), "{arguments:?}");
        }
    }

    #[test]
    fn takes_two_different_passwords() {
        let (act, look) = (&"a".repeat(64), &"b".repeat(64));
        let read = |text: &str| passwords(text.as_bytes());
        let want = Some([act.clone(), look.clone()]);
        assert_eq!(read(&format!("{act}\n{look}\n")), want);
        for text in [
            String::new(),
            format!("{act}\n"),
            format!("{act}\n{look}"),
            format!("{act}\n{act}\n"),
            format!("{act}\n{}\n", &look[1..]),
            format!("{}\n{look}\n", act.to_uppercase()),
            format!("{act}\n{look}\n\n"),
            format!("{act}\n{look}\n{act}\n"),
            format!("\n{act}\n{look}\n"),
            format!("{act}\r\n{look}\r\n"),
        ] {
            assert_eq!(read(&text), None, "{text:?}");
        }
    }

    #[test]
    fn refuses_other_arguments() {
        let (id, sum) = (&"a".repeat(32), &"f".repeat(64));
        let (short, upper) = (&sum[1..], &format!("{}F", &sum[1..]));
        let base = ["pateat", "check", "1.2.3", id, sum, "10"];
        for arguments in [
            &[][..],
            &["supervisor", "--help"],
            &["browse", "serve"],
            &["/opt/lustret/supervisor"],
            &["pateat"],
            &["files", "/files/in"],
            &["desk", sum],
            &["desk", sum, sum],
            &["desk", "--port"],
            &base[..5],
            &[&base[..], &["extra"]].concat(),
        ] {
            assert_eq!(chosen(arguments), None, "{arguments:?}");
        }
        let (long_id, bad_id) = (&format!("{id}a"), &format!("q{}", &id[1..]));
        let long_sum = &format!("{sum}0");
        for (index, values) in [
            &["/opt/lustret/pateat", "supervisor", "other"][..],
            &["run", "CHECK", "--install"],
            &["1.2", "v1.2.3", "0.0.0", "1.2.3.4", "1.65536.0", "01.2.3"],
            &[&id[1..], long_id, bad_id],
            &[short, long_sum, upper],
            &["0", "-1", "01", "+1", "26214401", "18446744073709551616"],
        ]
        .into_iter()
        .enumerate()
        {
            let nul = format!("{}\0", base[index]);
            for value in values.iter().copied().chain(["", &nul, "../other"]) {
                let mut arguments = base;
                arguments[index] = value;
                assert_eq!(chosen(&arguments), None, "{arguments:?}");
            }
        }
    }
}
