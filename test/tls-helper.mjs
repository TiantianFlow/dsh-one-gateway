import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

function openssl(args, options = {}) {
  return execFileSync('openssl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options })
}

/**
 * Generate a clearly-fake operator certificate for tests. Never used at runtime.
 */
export function writeFakeTls(options = {}) {
  const {
    hostname = 'gateway.example.invalid',
    ip,
    days = 2,
    notBefore,
    notAfter,
    keyMode = 0o600,
    directory = mkdtempSync(join(tmpdir(), 'dsh-one-gateway-tls-')),
    san,
  } = options
  const keyPath = join(directory, options.keyName ?? 'key.pem')
  const certPath = join(directory, options.certName ?? 'cert.pem')
  const names = san ?? [
    `DNS:${hostname}`,
    ...(ip ? [`IP:${ip}`] : []),
  ]
  const args = [
    'req', '-newkey', 'rsa:2048', '-sha256', '-nodes',
    '-keyout', keyPath,
    '-subj', `/CN=${hostname}`,
    '-addext', `subjectAltName=${names.join(',')}`,
  ]
  if (notBefore || notAfter) {
    // OpenSSL 3.0 supports explicit validity dates on ca, but not req -x509.
    const cwd = mkdtempSync(join(directory, 'ca-'))
    openssl([...args, '-new', '-out', join(cwd, 'request.pem')])
    writeFileSync(join(cwd, 'index.txt'), '')
    writeFileSync(join(cwd, 'serial'), '01\n')
    writeFileSync(join(cwd, 'openssl.cnf'), `[ca]
default_ca = test
[test]
database = index.txt
serial = serial
new_certs_dir = .
default_md = sha256
copy_extensions = copy
policy = subject
[subject]
commonName = supplied
`)
    openssl([
      'ca', '-selfsign', '-batch', '-notext', '-config', 'openssl.cnf',
      '-keyfile', resolve(keyPath), '-in', 'request.pem', '-out', resolve(certPath),
      ...(notBefore ? ['-startdate', notBefore] : []),
      ...(notAfter ? ['-enddate', notAfter] : ['-days', String(days)]),
    ], { cwd })
  } else {
    openssl([...args, '-x509', '-out', certPath, '-days', String(days)])
  }
  chmodSync(keyPath, keyMode)
  chmodSync(certPath, 0o644)
  return { directory, keyPath, certPath, hostname }
}

export function writeUnrelatedKey(directory, name = 'other-key.pem', mode = 0o600) {
  const keyPath = join(directory, name)
  openssl(['genrsa', '-out', keyPath, '2048'])
  chmodSync(keyPath, mode)
  return keyPath
}

export function writeInvalidPem(directory, name, mode = 0o600) {
  const path = join(directory, name)
  writeFileSync(path, 'this is not a certificate\n', { mode })
  chmodSync(path, mode)
  return path
}
