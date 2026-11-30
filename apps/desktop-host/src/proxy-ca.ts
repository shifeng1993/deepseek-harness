/** Desktop launch settings for scoped trust of TLS certificates issued by a proxy. */

import { parseProxyCaEndpoint, parseProxyCaPem } from '@deepseek-ai/dsh-http-proxy'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { RunProfileOptions } from '@deepseek-ai/dsh/profile-boot'
import { HarnessError } from '@deepseek-ai/dsh-error'

const ENDPOINT = 'DSH_PROXY_CA_ENDPOINT'
const FILE = 'DSH_PROXY_CA_FILE'

function invalid(message: string): HarnessError {
  // Fatal Host diagnostics include nested causes. Report the setting and remedy without exposing file paths or values.
  return new HarnessError(message, 'DESKTOP_PROXY_CA_INVALID')
}

/**
 * Load a deployment's CA configuration before the Desktop profile starts.
 * @param environment - the Desktop Host launch snapshot.
 * @param signal - terminates loading when the Desktop parent shuts down.
 * @returns validated additional CAs and their proxy endpoint, or undefined when both settings are absent.
 * @throws a redacted configuration error if the pair, endpoint, or CA bundle is invalid.
 */
export async function loadDesktopProxyCa(
  environment: Pick<RunProfileOptions['environment'], 'get'>,
  signal?: AbortSignal,
): Promise<RunProfileOptions['proxyCa']> {
  signal?.throwIfAborted()
  const endpointEntry = environment.get(ENDPOINT)
  const fileEntry = environment.get(FILE)
  if (endpointEntry === undefined && fileEntry === undefined) return undefined
  if (endpointEntry === undefined || fileEntry === undefined || endpointEntry.source !== fileEntry.source) {
    throw invalid(`Set ${ENDPOINT} and ${FILE} together in the same source, or remove both settings.`)
  }

  const endpoint = parseProxyCaEndpoint(endpointEntry.value)
  if (endpoint === null) {
    throw invalid(`${ENDPOINT} must be an HTTP or HTTPS proxy origin with no credentials, path, query, or fragment.`)
  }

  const file = fileEntry.value.trim()
  if (!isAbsolute(file)) throw invalid(`${FILE} must be an absolute path to a PEM file.`)
  let content: string
  try {
    content = await readFile(file, { encoding: 'utf8', signal })
  } catch (_readError) {
    signal?.throwIfAborted()
    throw invalid(`Unable to read ${FILE}. Check that it points to a readable PEM file.`)
  }

  const certificates = await parseProxyCaPem(content)
  if (certificates === null) throw invalid(`${FILE} must contain only PEM CA certificates.`)
  return { endpoint, certificates }
}
