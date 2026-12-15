import * as core from '@actions/core'
import { LocalWorkspace } from '@pulumi/pulumi/automation'
import * as path from 'path'
import * as fs from 'fs/promises'
import shell from 'shelljs'

export interface VerifyReleaseOptions {
  runtime: string
  directory: string
  provider: string
  providerVersion: string
  packageVersion: string
  publisher: string
  goModuleTemplate: string
}

/**
 * Performs a preview of the application using the specific SDK and therefore provider version.
 * @param milliseconds The number of milliseconds to wait.
 * @returns {Promise<string>} Resolves with 'done!' after the wait is over.
 */
export async function verifyRelease(opts: VerifyReleaseOptions): Promise<void> {
  // Copy to temporary directory to avoid modifying the original
  core.debug(`Creating temporary directory`)
  const tempDir = await fs.mkdtemp(
    path.join(shell.tempdir(), 'pulumi-verify-release-')
  )
  core.debug(`Copying ${opts.directory} to ${tempDir}`)
  shell.cp('-r', opts.directory, tempDir)
  const wd = path.join(tempDir, path.basename(opts.directory))
  core.debug(`Temp working directory: ${wd}`)

  try {
    core.debug(`Creating stack "verify-release" in ${wd}`)
    const stack = await LocalWorkspace.createStack(
      {
        stackName: 'verify-release',
        workDir: wd
      },
      {
        workDir: opts.directory,
        // Force use of a local backend for isolation
        secretsProvider: 'passphrase',
        envVars: {
          PULUMI_CONFIG_PASSPHRASE: 'correct-horse-battery-staple',
          PULUMI_BACKEND_URL: buildBackendPath(tempDir),
          // Disable ambient plugins to ensure the correct provider version is downloaded in case there's a local build on the path
          PULUMI_IGNORE_AMBIENT_PLUGINS: 'true'
        }
      }
    )

    await installPackageVersion(wd, opts)

    core.debug(`Running pulumi preview`)
    const previewResult = await stack.preview({})
    core.debug(previewResult.stdout)
    core.debug(previewResult.stderr)
  } finally {
    core.debug(`Cleaning up temporary directory`)
    shell.rm('-rf', tempDir)
  }
}

async function installPackageVersion(
  wd: string,
  opts: VerifyReleaseOptions
): Promise<void> {
  switch (opts.runtime) {
    case 'nodejs':
      await installNpmPackageVersion(wd, opts)
      break
    case 'python':
      await installPipPackageVersion(wd, opts)
      break
    case 'dotnet':
      await installDotnetPackageVersion(wd, opts)
      break
    case 'go':
      await installGoPackageVersion(wd, opts)
      break
  }
}

async function installNpmPackageVersion(
  cwd: string,
  opts: VerifyReleaseOptions
): Promise<void> {
  const packageRef = `@${opts.publisher}/${opts.provider}`
  // Wait for up to 15 minutes for the package to be available on PyPI
  const startTime = Date.now()
  while (!isNpmPackageAvailable(cwd, packageRef, opts.packageVersion)) {
    core.debug(
      `Waiting for ${packageRef}@${opts.packageVersion} to be available on NPM`
    )
    if (Date.now() - startTime > 15 * 60 * 1000) {
      throw new Error(
        `Timed out waiting for ${packageRef}@${opts.packageVersion} to be available on NPM`
      )
    }
    await new Promise(resolve => setTimeout(resolve, 5000)) // 5 seconds
  }
  core.debug(`Removing any existing npm package: ${packageRef}`)
  shell.exec(`npm remove ${packageRef}`, { cwd })

  const packageVersionRef = `${packageRef}@${opts.packageVersion}`
  core.debug(`Installing npm package: ${packageVersionRef}`)
  shell.exec(`npm install ${packageVersionRef}`, { cwd, fatal: true })
}

function isNpmPackageAvailable(
  cwd: string,
  packageRef: string,
  packageVersion: string
): boolean {
  const checkVersionExistsCmd = shell.exec(
    `npm info ${packageRef}@${packageVersion} version`,
    {
      cwd,
      silent: true,
      fatal: false
    }
  )
  if (checkVersionExistsCmd.code !== 0) {
    return false
  }
  if (!checkVersionExistsCmd.stdout.includes(packageVersion)) {
    throw new Error(
      `Returned package version doesn't match requested version: ${checkVersionExistsCmd.stdout}`
    )
  }
  return true
}

async function installPipPackageVersion(
  cwd: string,
  opts: VerifyReleaseOptions
): Promise<void> {
  const packageRef = `${opts.publisher}-${opts.provider}`
  const vEnvCmd = `python3 -m venv venv`
  core.debug(`Creating virtualenv: ${vEnvCmd}`)
  if (shell.exec(vEnvCmd, { cwd, fatal: true }).code !== 0) {
    throw new Error('Failed to create virtualenv')
  }

  let pip = './venv/bin/pip'
  if (process.platform === 'win32') {
    pip = 'venv\\Scripts\\python3.exe -m pip'
  }

  const uninstallCmd = `${pip} uninstall -y ${packageRef}`
  core.debug(`Removing any existing pip package: ${uninstallCmd}`)
  if (shell.exec(uninstallCmd, { cwd }).code !== 0) {
    core.debug(`Failed to uninstall ${packageRef}`)
  }

  const packageVersionRef = `${packageRef}==${opts.packageVersion}`
  const installCmd = `${pip} install ${packageVersionRef}`
  core.debug(`Installing pip package: ${installCmd}`)
  // Retry the install itself for up to 15 minutes, since a freshly published
  // version takes a while to become installable. The availability probe is
  // only a cheap pre-check that avoids a doomed install attempt; the install
  // is the real gate, so the probe could be dropped without changing outcomes.
  await retryUntil(
    `${packageVersionRef} to install from PyPI`,
    { timeoutMs: 15 * 60 * 1000 },
    () => {
      if (!isPypiPackageAvailable(cwd, pip, packageRef, opts.packageVersion)) {
        return false
      }
      const installExec = shell.exec(installCmd, { cwd })
      if (installExec.code === 0) {
        return true
      }
      const failureDetail = `Failed to install ${packageVersionRef}: \n${installExec.stderr}\n${installExec.stdout}`
      core.debug(failureDetail)
      return { done: false, failureDetail }
    }
  )

  const installReqCmd = `${pip} install -r requirements.txt`
  core.debug(`Installing requirements.txt: installReqCmd`)
  if (shell.exec(installReqCmd, { cwd, fatal: true }).code !== 0) {
    throw new Error(`Failed to install requirements.txt`)
  }
}

function isPypiPackageAvailable(
  cwd: string,
  pip: string,
  packageRef: string,
  packageVersion: string
): boolean {
  const versions = shell.exec(`${pip} index versions --pre "${packageRef}"`, {
    cwd,
    silent: true
  }).stdout
  return versions.includes(packageVersion)
}

async function installDotnetPackageVersion(
  cwd: string,
  opts: VerifyReleaseOptions
): Promise<void> {
  const packageRef = `${opts.publisher}.${opts.provider}`
  const removeCmd = `dotnet remove package ${packageRef}`
  core.debug(`Removing any existing dotnet package: ${removeCmd}`)
  const removeExec = shell.exec(removeCmd, { cwd })
  if (removeExec.code !== 0) {
    core.debug(
      `Failed to remove ${packageRef}: \n${removeExec.stderr}\n${removeExec.stdout}`
    )
  }

  const packageVersionRef = `${packageRef} --version "[${opts.packageVersion}]"`
  const addCmd = `dotnet add package ${packageVersionRef}`
  core.debug(`Installing dotnet package: ${addCmd}`)
  // Retry the install itself for up to an hour, since a freshly published
  // version takes a while to become installable. The availability probe is
  // only a cheap pre-check that avoids a doomed install attempt; the install
  // is the real gate, so the probe could be dropped without changing outcomes.
  await retryUntil(
    `${packageRef}==${opts.packageVersion} to install from NuGet`,
    { timeoutMs: 60 * 60 * 1000 },
    async () => {
      if (!(await isNugetPackageAvailable(packageRef, opts.packageVersion))) {
        return false
      }
      // `isNugetPackageAvailable` queries nuget.org directly and bypasses any
      // local cache, but `dotnet add package` resolves the version through
      // NuGet's own HTTP cache, which keeps a source's package-version list
      // for 30 minutes regardless of how often we retry (`dotnet add
      // package` has no `--no-http-cache` equivalent of `dotnet restore`).
      // Once one attempt observes a version list from before this release,
      // every retry would keep reading that same stale list - and failing
      // with NU1102 - for up to 30 minutes even though the probe above just
      // confirmed the version is live. Clear it first so every attempt
      // re-queries the feed.
      clearNugetHttpCache()
      const addExec = shell.exec(addCmd, { cwd })
      if (addExec.code === 0) {
        return true
      }
      const failureDetail = `Failed to install ${packageVersionRef}: \n${addExec.stderr}\n${addExec.stdout}`
      core.debug(failureDetail)
      return { done: false, failureDetail }
    }
  )

  // Recursively delete the folder ${cwd}/obj to make sure obj/project.assets.json is deleted. This is a workaround for
  // .NET version selection, sometimes on Mac OS and Windows runners when .NET 8 and 9 are available together, `dotnet
  // add package` uses 9 but `pulumi preview` uses 8 and fails to read obj/project.assets.json that references 9. In
  // contrast, ubuntu-latest runners succeed and select 8 uniformly.
  //
  // With this workaround `pulumi preview` no longer fails but re-fetches the refs to rebuild obj/project.assets.json.
  const objPath = path.join(cwd, 'obj')
  core.debug(`Cleaning up obj folder: ${objPath}`)
  try {
    await fs.rm(objPath, { recursive: true, force: true })
  } catch (err) {
    core.debug(`Failed to remove obj folder: ${err}`)
  }
}

/**
 * Outcome of a single {@link retryUntil} attempt. A bare boolean is shorthand
 * for `{ done: <boolean> }`; the object form lets a failing attempt carry a
 * human-readable detail (e.g. a command's stderr) that is appended to the
 * timeout error, so the real cause is visible in the default job log rather
 * than only under core.debug.
 */
type RetryAttempt = boolean | { done: boolean; failureDetail?: string }

export async function retryUntil(
  description: string,
  opts: { timeoutMs: number; intervalMs?: number },
  attempt: () => RetryAttempt | Promise<RetryAttempt>
): Promise<void> {
  const startTime = Date.now()
  for (;;) {
    const outcome = await attempt()
    if (typeof outcome === 'boolean' ? outcome : outcome.done) {
      return
    }
    core.debug(`Waiting for ${description}`)
    if (Date.now() - startTime > opts.timeoutMs) {
      const detail =
        typeof outcome === 'boolean' ? undefined : outcome.failureDetail
      throw new Error(
        `Timed out waiting for ${description}${detail ? `\n${detail}` : ''}`
      )
    }
    await new Promise(resolve => setTimeout(resolve, opts.intervalMs ?? 5000))
  }
}

/**
 * Clears NuGet's local HTTP cache (see
 * https://learn.microsoft.com/en-us/nuget/consume-packages/managing-the-global-packages-and-cache-folders#http-cache),
 * which otherwise serves a per-source list of package versions for up to 30
 * minutes before re-checking the feed. `dotnet add package` and `dotnet
 * restore` share this cache; only `dotnet restore` exposes a flag
 * (`--no-http-cache`) to bypass it, so clearing it is the only lever
 * available to `dotnet add package`.
 */
export function clearNugetHttpCache(): void {
  const clearCmd = `dotnet nuget locals http-cache --clear`
  const clearExec = shell.exec(clearCmd)
  if (clearExec.code !== 0) {
    core.debug(
      `Failed to clear NuGet http-cache: \n${clearExec.stderr}\n${clearExec.stdout}`
    )
  }
}

export async function isNugetPackageAvailable(
  packageRef: string,
  packageVersion: string
): Promise<boolean> {
  // API methods: https://api.nuget.org/v3/index.json
  const url = `https://api.nuget.org/v3-flatcontainer/${packageRef.toLowerCase()}/${packageVersion.toLowerCase()}/${packageRef.toLowerCase()}.${packageVersion.toLowerCase()}.nupkg`
  try {
    const response = await fetch(url, {
      method: 'HEAD'
    })

    return response.ok
  } catch (err) {
    // A transient network error tells us nothing about whether the package is
    // published, so treat it as "not yet available" and let the caller retry
    // until its timeout rather than failing the whole job on one bad request.
    // Every rejection is treated the same way, matching how the sibling npm and
    // PyPI probes treat any failed exec as "not available". The base URL is a
    // valid absolute URL, so no package ref or version can make it unparseable.
    core.debug(`Failed to query NuGet for ${packageRef}: ${err}`)
    return false
  }
}

async function installGoPackageVersion(
  cwd: string,
  opts: VerifyReleaseOptions
): Promise<void> {
  const majorVersion = parseInt(opts.providerVersion.split('.')[0], 10)
  const moduleVersionSuffix = majorVersion >= 2 ? `/v${majorVersion}` : ''
  const packageRef = opts.goModuleTemplate
    .replace('{publisher}', opts.publisher)
    .replace('{provider}', opts.provider)
    .replace('{moduleVersionSuffix}', moduleVersionSuffix)
  const packageVersionRef = `${packageRef}@${opts.packageVersion}`
  const addCmd = `go mod edit -require=${packageVersionRef}`
  core.debug(`Installing go package: ${addCmd}`)
  const addExec = shell.exec(addCmd, { cwd, fatal: true })
  if (addExec.code !== 0) {
    throw new Error(
      `Failed to install ${packageVersionRef}: \n${addExec.stderr}\n${addExec.stdout}`
    )
  }

  const modCmd = `go mod tidy`
  core.debug(`Tidying go modules: ${modCmd}`)
  const modExec = shell.exec(modCmd, { cwd, fatal: true })
  if (modExec.code !== 0) {
    throw new Error(
      `Failed to tidy go modules: \n${modExec.stderr}\n${modExec.stdout}`
    )
  }
}

function buildBackendPath(tempDir: string): string {
  // Check if we're running on windows
  if (process.platform === 'win32') {
    return `file://${tempDir.replace(/\\/g, '//')}`
  }
  return `file://${tempDir}`
}
