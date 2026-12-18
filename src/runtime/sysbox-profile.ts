import type Docker from 'dockerode';
import type { DockerHardeningConfig } from '../config/config.types';

// Read by Sysbox before the entrypoint runs. Keep these out of caller control.
const profileEnv = [
  'SYSBOX_SYSCONT_MODE=FALSE',
  'SYSBOX_HONOR_CAPS=TRUE',
  'SYSBOX_ALLOW_TRUSTED_XATTR=FALSE',
];

export class SysboxProfileError extends Error {}

const reserved = (pair: string) => /^SYSBOX_/i.test(pair);

export function applicationEnv(env: string[]): string[] {
  if (env.some(reserved)) {
    throw new SysboxProfileError('SYSBOX_* is reserved by the runtime');
  }
  return [...env, ...profileEnv];
}

export function requireApplicationConfig(
  runtime: string,
  config: Required<DockerHardeningConfig>,
): void {
  if (
    runtime !== 'sysbox-runc' ||
    config.sysboxApplicationMode !== true ||
    config.dropAllCaps !== true ||
    config.noNewPrivileges !== true ||
    config.seccompProfile.trim() !== 'default' ||
    !config.apparmorProfile.trim() ||
    config.apparmorProfile.trim() === 'unconfined' ||
    !Number.isSafeInteger(config.pidsLimit) ||
    config.pidsLimit < 1
  ) {
    throw new SysboxProfileError(
      'sysboxApplicationMode requires sysbox-runc, dropAllCaps, noNewPrivileges, default seccomp, an AppArmor profile and a positive PID limit',
    );
  }
}

// Inspect Docker's merged environment, including values inherited from images
// and committed snapshots. Never log the values or start a rejected container.
export function checkApplicationContainer(
  info: Docker.ContainerInspectInfo,
  config: Required<DockerHardeningConfig>,
): void {
  const values = info.Config?.Env?.filter(reserved) ?? [];
  const host = info.HostConfig;
  const opts: string[] = host?.SecurityOpt ?? [];
  if (
    values.length !== profileEnv.length ||
    !profileEnv.every((entry) => values.includes(entry)) ||
    host?.Runtime !== 'sysbox-runc' ||
    host.Privileged !== false ||
    !host.CapDrop?.includes('ALL') ||
    host.CapAdd?.length ||
    !opts.includes('apparmor=' + config.apparmorProfile.trim()) ||
    !opts.some((opt) => /^no-new-privileges([:=]true)?$/.test(opt)) ||
    opts.some((opt) => /^seccomp[:=]/.test(opt)) ||
    !host.PidsLimit ||
    host.PidsLimit < 1 ||
    host.PidsLimit > config.pidsLimit
  ) {
    throw new SysboxProfileError(
      'Container does not match the Sysbox application profile',
    );
  }
}
