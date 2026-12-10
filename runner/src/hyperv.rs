//! Windows Hyper-V-isolated container backend.
//!
//! Microsoft documents Hyper-V-isolated containers—not process-isolated
//! containers—as the robust Windows container security boundary. This adapter
//! therefore never accepts Docker's default or `process` isolation as strong.

use crate::sandbox::{
    CommandOutcome, CommandTermination, ExecutionPolicy, IsolationAttestation, IsolationError,
    IsolationMechanism, IsolationProfile,
};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const CONTAINER_WORKTREE: &str = r"C:\workspace";
const INSPECT_TEMPLATE: &str =
    "{{.HostConfig.Isolation}}|{{.HostConfig.NetworkMode}}|{{.HostConfig.ReadonlyRootfs}}|{{.Config.User}}|{{.Config.Image}}";

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HyperVContainerConfig {
    docker_executable: PathBuf,
    image: String,
    memory_bytes: u64,
    cpu_count: u16,
}

impl HyperVContainerConfig {
    pub fn new(
        docker_executable: impl Into<PathBuf>,
        image: impl Into<String>,
        memory_bytes: u64,
        cpu_count: u16,
    ) -> Result<Self, IsolationError> {
        if !cfg!(windows) {
            return Err(platform_error(
                io::ErrorKind::Unsupported,
                "Hyper-V containers are available only on Windows",
            ));
        }
        let docker_executable =
            fs::canonicalize(docker_executable.into()).map_err(IsolationError::Platform)?;
        if !docker_executable.is_file() {
            return Err(platform_error(
                io::ErrorKind::InvalidInput,
                "Docker executable is not a file",
            ));
        }
        let image = image.into();
        validate_pinned_image(&image)?;
        if memory_bytes == 0 || cpu_count == 0 {
            return Err(platform_error(
                io::ErrorKind::InvalidInput,
                "container CPU and memory limits must be non-zero",
            ));
        }
        Ok(Self {
            docker_executable,
            image,
            memory_bytes,
            cpu_count,
        })
    }

    /// Runs a real no-op container. A daemon setting or inspect label alone is
    /// not attestation: Hyper-V availability is proven only when start succeeds.
    pub fn attest(&self) -> Result<IsolationAttestation, IsolationError> {
        let temporary = std::env::temp_dir();
        let container = self.create(
            &temporary,
            OsStr::new("cmd.exe"),
            [
                OsStr::new("/D"),
                OsStr::new("/S"),
                OsStr::new("/C"),
                OsStr::new("exit 0"),
            ],
            false,
        )?;
        let result = self.start_and_remove(&container.id);
        result.map(|_| container.attestation)
    }

    pub(crate) fn execute<I, S>(
        &self,
        worktree: &Path,
        policy: &ExecutionPolicy,
        program: &OsStr,
        arguments: I,
    ) -> Result<CommandOutcome, IsolationError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        if policy.minimum_profile() > IsolationProfile::MicroVmHardened {
            return Err(IsolationError::Unavailable {
                required: policy.minimum_profile(),
                attested: vec![IsolationProfile::MicroVmHardened],
            });
        }
        let container = self.create(worktree, program, arguments, true)?;
        let output = self.start_and_remove(&container.id)?;
        Ok(CommandOutcome {
            isolation: container.attestation,
            warnings: Vec::new(),
            termination: CommandTermination::Exited,
            status_code: output.status.code(),
            stdout: output.stdout,
            stderr: output.stderr,
        })
    }

    fn create<I, S>(
        &self,
        worktree: &Path,
        program: &OsStr,
        arguments: I,
        mount_worktree: bool,
    ) -> Result<CreatedContainer, IsolationError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let mut create_args = vec![
            OsString::from("create"),
            OsString::from("--pull=never"),
            OsString::from("--isolation=hyperv"),
            OsString::from("--network=none"),
            OsString::from("--read-only"),
            OsString::from("--user=ContainerUser"),
            OsString::from(format!("--memory={}", self.memory_bytes)),
            OsString::from(format!("--cpus={}", self.cpu_count)),
        ];
        if mount_worktree {
            let worktree = worktree.canonicalize().map_err(IsolationError::Platform)?;
            let worktree_text = worktree.to_string_lossy();
            if worktree_text.contains(',') {
                return Err(platform_error(
                    io::ErrorKind::InvalidInput,
                    "worktree path cannot contain a comma for a Docker --mount argument",
                ));
            }
            create_args.push(OsString::from(format!(
                "--mount=type=bind,src={worktree_text},dst={CONTAINER_WORKTREE}"
            )));
            create_args.push(OsString::from(format!("--workdir={CONTAINER_WORKTREE}")));
        }
        create_args.push(OsString::from(&self.image));
        create_args.push(program.to_owned());
        create_args.extend(
            arguments
                .into_iter()
                .map(|argument| argument.as_ref().to_owned()),
        );

        let output = self.docker(create_args)?;
        require_success("create Hyper-V container", &output)?;
        let id = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if id.len() < 12 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(platform_error(
                io::ErrorKind::InvalidData,
                "Docker create returned an invalid container ID",
            ));
        }

        match self.inspect(&id) {
            Ok(attestation) => Ok(CreatedContainer { id, attestation }),
            Err(error) => {
                let _ = self.remove(&id);
                Err(error)
            }
        }
    }

    fn inspect(&self, id: &str) -> Result<IsolationAttestation, IsolationError> {
        let output = self.docker([
            OsStr::new("inspect"),
            OsStr::new("--format"),
            OsStr::new(INSPECT_TEMPLATE),
            OsStr::new(id),
        ])?;
        require_success("inspect Hyper-V container", &output)?;
        let observed = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        let expected = format!("hyperv|none|true|ContainerUser|{}", self.image);
        if observed != expected {
            return Err(platform_error(
                io::ErrorKind::PermissionDenied,
                format!(
                    "container isolation attestation mismatch: expected {expected}, observed {observed}"
                ),
            ));
        }
        Ok(IsolationAttestation {
            profile: IsolationProfile::MicroVmHardened,
            mechanism: IsolationMechanism::WindowsHyperVContainer,
            evidence: vec![
                "dockerIsolation=hyperv".to_owned(),
                "networkMode=none".to_owned(),
                "readOnlyRoot=true".to_owned(),
                "containerUser=ContainerUser".to_owned(),
                format!("image={}", self.image),
            ],
        })
    }

    fn start_and_remove(&self, id: &str) -> Result<Output, IsolationError> {
        let result = self.docker([OsStr::new("start"), OsStr::new("--attach"), OsStr::new(id)]);
        let cleanup = self.remove(id);
        match (result, cleanup) {
            (Ok(output), Ok(())) => {
                require_success("start Hyper-V container", &output)?;
                Ok(output)
            }
            (Err(error), _) => Err(error),
            (Ok(_), Err(error)) => Err(error),
        }
    }

    fn remove(&self, id: &str) -> Result<(), IsolationError> {
        let output = self.docker([OsStr::new("rm"), OsStr::new("--force"), OsStr::new(id)])?;
        require_success("remove Hyper-V container", &output)
    }

    fn docker<I, S>(&self, arguments: I) -> Result<Output, IsolationError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        Command::new(&self.docker_executable)
            .args(arguments)
            .output()
            .map_err(IsolationError::Platform)
    }
}

struct CreatedContainer {
    id: String,
    attestation: IsolationAttestation,
}

fn validate_pinned_image(image: &str) -> Result<(), IsolationError> {
    let Some((repository, digest)) = image.rsplit_once("@sha256:") else {
        return Err(platform_error(
            io::ErrorKind::InvalidInput,
            "container image must be pinned by sha256 digest",
        ));
    };
    if repository.is_empty()
        || digest.len() != 64
        || !digest.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(platform_error(
            io::ErrorKind::InvalidInput,
            "container image has an invalid sha256 digest",
        ));
    }
    Ok(())
}

fn require_success(operation: &str, output: &Output) -> Result<(), IsolationError> {
    if output.status.success() {
        return Ok(());
    }
    Err(platform_error(
        io::ErrorKind::Other,
        format!(
            "{operation} failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ),
    ))
}

fn platform_error(kind: io::ErrorKind, message: impl Into<String>) -> IsolationError {
    IsolationError::Platform(io::Error::new(kind, message.into()))
}

#[cfg(test)]
mod tests {
    use super::validate_pinned_image;

    #[test]

    fn image_reference_must_be_digest_pinned() {
        assert!(validate_pinned_image("mcr.microsoft.com/windows/nanoserver:ltsc2022").is_err());
        assert!(validate_pinned_image("repo@sha256:abc").is_err());
        assert!(validate_pinned_image(&format!("repo@sha256:{}", "a".repeat(64))).is_ok());
    }
}
