//! Trust-derived isolation admission and platform execution backends.
//!
//! ADR-003 makes the profile attestation—not host configuration or a requested
//! label—the authority. Model-generated and otherwise untrusted execution
//! requires a strong profile and fails closed when none is measured.

use std::error::Error;
use std::ffi::OsStr;
use std::fmt;
use std::io;
use std::path::Path;
use std::process::{Command, Stdio};

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum IsolationProfile {
    ReadOnlyInspect,
    TrustedLocalProcess,
    ContainerStrong,
    MicroVmHardened,
}

impl IsolationProfile {
    pub fn is_strong(self) -> bool {
        matches!(self, Self::ContainerStrong | Self::MicroVmHardened)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IsolationMechanism {
    WindowsJobObject,
    WindowsNativeRestrictedUser,
    WindowsHyperVContainer,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IsolationAttestation {
    pub profile: IsolationProfile,
    pub mechanism: IsolationMechanism,
    pub evidence: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HostIsolationCapabilities {
    pub attestations: Vec<IsolationAttestation>,
}

impl HostIsolationCapabilities {
    pub fn supports(&self, required: IsolationProfile) -> bool {
        self.attestations
            .iter()
            .any(|attestation| attestation.profile >= required)
    }

    pub fn profiles(&self) -> Vec<IsolationProfile> {
        self.attestations
            .iter()
            .map(|attestation| attestation.profile)
            .collect()
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum IsolationWarning {
    NotAHostileCodeBoundary { trust_evidence_ref: String },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TrustClassification {
    ModelGenerated,
    Untrusted,
    ExplicitlyTrusted { evidence_ref: String },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExecutionPolicy {
    trust: TrustClassification,
    minimum_profile: IsolationProfile,
}

impl ExecutionPolicy {
    pub fn model_generated() -> Self {
        Self {
            trust: TrustClassification::ModelGenerated,
            minimum_profile: IsolationProfile::ContainerStrong,
        }
    }

    pub fn untrusted() -> Self {
        Self {
            trust: TrustClassification::Untrusted,
            minimum_profile: IsolationProfile::ContainerStrong,
        }
    }

    pub fn explicitly_trusted(evidence_ref: impl Into<String>) -> Result<Self, IsolationError> {
        let evidence_ref = evidence_ref.into();
        if evidence_ref.trim().is_empty() {
            return Err(IsolationError::MissingTrustEvidence);
        }
        Ok(Self {
            trust: TrustClassification::ExplicitlyTrusted { evidence_ref },
            minimum_profile: IsolationProfile::TrustedLocalProcess,
        })
    }

    pub fn minimum_profile(&self) -> IsolationProfile {
        self.minimum_profile
    }

    pub fn trust(&self) -> &TrustClassification {
        &self.trust
    }

    pub fn require_at_least(mut self, profile: IsolationProfile) -> Self {
        if profile > self.minimum_profile {
            self.minimum_profile = profile;
        }
        self
    }
}

#[derive(Debug)]
pub enum IsolationError {
    MissingTrustEvidence,
    Unavailable {
        required: IsolationProfile,
        attested: Vec<IsolationProfile>,
    },
    Platform(io::Error),
}

impl fmt::Display for IsolationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingTrustEvidence => {
                write!(formatter, "explicit trust requires a durable evidence reference")
            }
            Self::Unavailable { required, attested } => write!(
                formatter,
                "required isolation profile {required:?} is unavailable; attested profiles: {attested:?}"
            ),
            Self::Platform(error) => write!(formatter, "isolation platform error: {error}"),
        }
    }
}

impl Error for IsolationError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Platform(error) => Some(error),
            Self::MissingTrustEvidence | Self::Unavailable { .. } => None,
        }
    }
}

impl From<io::Error> for IsolationError {
    fn from(error: io::Error) -> Self {
        Self::Platform(error)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CommandTermination {
    Exited,
    TimedOut,
    Cancelled,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CommandOutcome {
    pub isolation: IsolationAttestation,
    pub warnings: Vec<IsolationWarning>,
    pub termination: CommandTermination,
    pub status_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

pub fn attest_host() -> Result<HostIsolationCapabilities, IsolationError> {
    Ok(HostIsolationCapabilities {
        attestations: platform::attest()?,
    })
}

pub(crate) fn run<I, S>(
    worktree: &Path,
    policy: &ExecutionPolicy,
    program: &OsStr,
    arguments: I,
) -> Result<CommandOutcome, IsolationError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let capabilities = attest_host()?;
    let selected = capabilities
        .attestations
        .iter()
        .filter(|capability| capability.profile >= policy.minimum_profile)
        .max_by_key(|capability| capability.profile)
        .cloned()
        .ok_or_else(|| IsolationError::Unavailable {
            required: policy.minimum_profile,
            attested: capabilities.profiles(),
        })?;

    // ADR-003: no local-process mechanism can satisfy an untrusted workload.
    if !matches!(policy.trust, TrustClassification::ExplicitlyTrusted { .. })
        && !selected.profile.is_strong()
    {
        return Err(IsolationError::Unavailable {
            required: IsolationProfile::ContainerStrong,
            attested: capabilities.profiles(),
        });
    }

    let mut command = Command::new(program);
    command
        .current_dir(worktree)
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let warning = match &policy.trust {
        TrustClassification::ExplicitlyTrusted { evidence_ref } => {
            vec![IsolationWarning::NotAHostileCodeBoundary {
                trust_evidence_ref: evidence_ref.clone(),
            }]
        }
        TrustClassification::ModelGenerated | TrustClassification::Untrusted => Vec::new(),
    };
    platform::spawn_and_wait(command, selected, warning).map_err(Into::into)
}

#[cfg(not(windows))]
mod platform {
    use super::{CommandOutcome, IsolationAttestation, IsolationWarning};
    use std::io;
    use std::process::Command;

    pub(super) fn attest() -> io::Result<Vec<IsolationAttestation>> {
        // ADR-003's macOS/Linux strong profiles are fast-follow implementations.
        // A bare process is not relabeled as trusted_local_process.
        Ok(Vec::new())
    }

    pub(super) fn spawn_and_wait(
        _command: Command,
        _attestation: IsolationAttestation,
        _warnings: Vec<IsolationWarning>,
    ) -> io::Result<CommandOutcome> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "no attested execution backend is available on this platform",
        ))
    }
}

#[cfg(windows)]
mod platform {
    use super::{
        CommandOutcome, CommandTermination, IsolationAttestation, IsolationMechanism,
        IsolationProfile, IsolationWarning,
    };
    use std::ffi::c_void;
    use std::io;
    use std::mem::size_of;
    use std::os::windows::io::AsRawHandle;
    use std::process::Command;
    use std::ptr::null_mut;

    type Handle = *mut c_void;
    type Bool = i32;
    type Dword = u32;

    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: Dword = 0x0000_2000;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;

    #[repr(C)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct BasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: Dword,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: Dword,
        affinity: usize,
        priority_class: Dword,
        scheduling_class: Dword,
    }

    #[repr(C)]
    struct ExtendedLimitInformation {
        basic_limit_information: BasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {

        fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> Handle;

        fn SetInformationJobObject(
            job: Handle,
            info_class: i32,
            info: *const c_void,
            info_length: Dword,
        ) -> Bool;

        fn AssignProcessToJobObject(job: Handle, process: Handle) -> Bool;

        fn CloseHandle(object: Handle) -> Bool;
    }

    struct Job(Handle);

    impl Job {
        fn create() -> io::Result<Self> {
            // SAFETY: null attributes/name request an unnamed job with default security.
            let handle = unsafe { CreateJobObjectW(null_mut(), std::ptr::null()) };
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }

            let information = ExtendedLimitInformation {
                basic_limit_information: BasicLimitInformation {
                    per_process_user_time_limit: 0,
                    per_job_user_time_limit: 0,
                    limit_flags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                    minimum_working_set_size: 0,
                    maximum_working_set_size: 0,
                    active_process_limit: 0,
                    affinity: 0,
                    priority_class: 0,
                    scheduling_class: 0,
                },
                io_info: IoCounters {
                    read_operation_count: 0,
                    write_operation_count: 0,
                    other_operation_count: 0,
                    read_transfer_count: 0,
                    write_transfer_count: 0,
                    other_transfer_count: 0,
                },
                process_memory_limit: 0,
                job_memory_limit: 0,
                peak_process_memory_used: 0,
                peak_job_memory_used: 0,
            };

            // SAFETY: `information` matches JOBOBJECT_EXTENDED_LIMIT_INFORMATION and
            // remains alive for the duration of this call.
            let configured = unsafe {
                SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&information as *const ExtendedLimitInformation).cast(),
                    size_of::<ExtendedLimitInformation>() as Dword,
                )
            };
            if configured == 0 {
                // SAFETY: `handle` is owned by this function and still valid.
                unsafe { CloseHandle(handle) };
                return Err(io::Error::last_os_error());
            }
            Ok(Self(handle))
        }

        fn assign(&self, process: Handle) -> io::Result<()> {
            // SAFETY: both handles are live. The child is waited before `self` drops.
            if unsafe { AssignProcessToJobObject(self.0, process) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: `self.0` is uniquely owned and closed exactly once.
            unsafe { CloseHandle(self.0) };
        }
    }

    pub(super) fn attest() -> io::Result<Vec<IsolationAttestation>> {
        // Creating and configuring the object proves the local kernel mechanism is
        // reachable now. Assignment is recorded only on the per-attempt attestation.
        drop(Job::create()?);
        Ok(vec![IsolationAttestation {
            profile: IsolationProfile::TrustedLocalProcess,
            mechanism: IsolationMechanism::WindowsJobObject,
            evidence: vec![
                "jobObjectCreated".to_owned(),
                "killOnJobCloseConfigured".to_owned(),
            ],
        }])
    }

    pub(super) fn spawn_and_wait(
        mut command: Command,
        mut attestation: IsolationAttestation,
        warnings: Vec<IsolationWarning>,
    ) -> io::Result<CommandOutcome> {
        let job = Job::create()?;
        let child = command.spawn()?;
        job.assign(child.as_raw_handle().cast())?;
        attestation.evidence.push("childAssignedToJob".to_owned());
        let output = child.wait_with_output()?;
        Ok(CommandOutcome {
            isolation: attestation,
            warnings,
            termination: CommandTermination::Exited,
            status_code: output.status.code(),
            stdout: output.stdout,
            stderr: output.stderr,
        })
    }
}
