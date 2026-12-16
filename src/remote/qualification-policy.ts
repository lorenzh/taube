// Keeps the release decision and the exact evidenced mux runtime in source.
export const productionAdmissionApproved: boolean = false;

export const qualifiedMuxRuntime = {
  platform: "linux",
  arch: "x64",
  kernel: "6.8.0-137-generic",
  node: "24.23.0",
  python: "3.11.2",
  sshSha256: "04f2ff5f506a3f332e7adeb1478a4c551ae74acdd328e6fb5c2495664d4064e6",
} as const;

export function matchesQualifiedPlatform(runtime: {
  platform: string;
  arch: string;
  kernel: string;
  node: string;
}) {
  const { platform, arch, kernel, node } = qualifiedMuxRuntime;
  return (
    runtime.platform === platform &&
    runtime.arch === arch &&
    runtime.kernel === kernel &&
    runtime.node === node
  );
}

export function acceptsQualifiedPython(version: string) {
  return version === qualifiedMuxRuntime.python;
}
