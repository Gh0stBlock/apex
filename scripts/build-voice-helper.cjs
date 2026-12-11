// Build the native voice helper (apex-voice) for Jarvis. This does not package, start or update Apex.
// Usage: node scripts/build-voice-helper.cjs   (optional APEX_VOICE_SCRATCH=<swift scratch path>)
'use strict'
const {execFileSync} = require('node:child_process')
const {chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync} = require('node:fs')
const {homedir} = require('node:os')
const {join, resolve} = require('node:path')

const XCRUN = '/usr/bin/xcrun'
const FLUID_REVISION = '503b4bd1bbf7220882de39fe8ae6716aae4132da'
const FLUID_VERSION = '0.17.7'

const root = resolve(__dirname, '..')
const packageDir = join(root, 'native', 'voice')
const scratch = process.env.APEX_VOICE_SCRATCH || join(packageDir, '.build')

function fail(message) {
  console.error(`build-voice-helper: ${message}`)
  process.exit(1)
}

function checkResolved() {
  const file = join(packageDir, 'Package.resolved')
  if (!existsSync(file)) fail('native/voice/Package.resolved is missing')
  let resolved
  try {
    resolved = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    fail('native/voice/Package.resolved is not valid JSON')
  }
  const pins = Array.isArray(resolved.pins) ? resolved.pins : []
  const pin = pins[0]
  if (
    pins.length !== 1 ||
    pin.identity !== 'fluidaudio' ||
    pin.state?.version !== FLUID_VERSION ||
    pin.state?.revision !== FLUID_REVISION
  ) {
    fail(`Package.resolved must pin exactly one package: fluidaudio ${FLUID_VERSION} at ${FLUID_REVISION}`)
  }
}

if (process.platform !== 'darwin' || process.arch !== 'arm64') fail('apex-voice builds only on Apple silicon macOS')
if (!existsSync(XCRUN)) fail(`${XCRUN} not found: install Xcode or the Command Line Tools`)
try {
  execFileSync(XCRUN, ['--find', 'swift'], {stdio: 'ignore'})
} catch {
  fail('the Swift toolchain is missing: install Xcode (macOS 26 SDK) and run xcode-select')
}

checkResolved()
const args = ['swift', 'build', '-c', 'release', '--arch', 'arm64', '--jobs', '2', '--scratch-path', scratch]
try {
  execFileSync(XCRUN, args, {cwd: packageDir, stdio: 'inherit'})
} catch {
  fail('swift build failed')
}
checkResolved()

const binDir = execFileSync(XCRUN, [...args, '--show-bin-path'], {cwd: packageDir, encoding: 'utf8'}).trim()
const product = join(binDir, 'apex-voice')
if (!existsSync(product)) fail(`built product not found at ${product}`)
const destinationDir = join(root, 'build', 'voice')
const destination = join(destinationDir, 'apex-voice')
mkdirSync(destinationDir, {recursive: true})
copyFileSync(product, destination)
chmodSync(destination, 0o755)
try {
  execFileSync('/usr/bin/strip', ['-x', destination], {stdio: 'inherit'})
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', destination], {stdio: 'ignore'})
} catch (error) {
  fail(`strip/sign failed: ${error.message}`)
}
const homePrefix = homedir().endsWith('/') ? homedir() : `${homedir()}/`
if (readFileSync(destination).includes(Buffer.from(homePrefix, 'utf8'))) {
  fail(`local home path (${homePrefix}) leaked into ${destination}`)
}

let version
try {
  version = JSON.parse(execFileSync(destination, ['--version'], {encoding: 'utf8', timeout: 10_000}).trim())
} catch (error) {
  fail(`build/voice/apex-voice --version failed: ${error.message}`)
}
if (version.name !== 'apex-voice' || version.protocol !== 1) fail(`unexpected --version output: ${JSON.stringify(version)}`)
console.log('Built build/voice/apex-voice (protocol 1).')
