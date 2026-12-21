import DaeLogo from '@/assets/images/dae.jpg'
import HonkLogo from '@/assets/images/honk.svg'
import MetacubexLogo from '@/assets/images/metacubex.jpg'
import { MIHOMO, MIHOMO_CHANNEL } from '@/constant'
import { fetchWithLocalCache } from '@/helper/cache'
import { getRequestErrorMessage } from '@/helper/request-error'
import { autoUpgradeCore, autoUpgradeDashboard, checkUpgradeCore } from '@/store/settings'
import { activeBackend } from '@/store/setup'
import type { Backend } from '@/types'
import { computed, nextTick, ref } from 'vue'
import { can, core, Core, resetCore } from './backend'
import { fetchCapabilities, resetCapabilities } from './capabilities'
import { driver } from './driver'

export const version = ref()
export const isCoreUpdateAvailable = ref(false)
export const isUIUpdateAvailable = ref(false)
export const zashboardVersion = ref(__APP_VERSION__ + '-alpha')

export type BackendProbe = {
  uuid: string
  status: 'probing' | 'connected' | 'failed'
  latency: number
  message: string
}

export const backendProbe = ref<BackendProbe | undefined>()

const detectCore = (versionString: string): Core => {
  if (/\bhonk\b/i.test(versionString)) return Core.Honk
  if (activeBackend.value?.type === 'dae') return Core.Dae
  if (!versionString) return Core.Unknown
  return Core.Mihomo
}

export const coreBrand = computed(() => {
  switch (core.value) {
    case Core.Honk:
      return { logo: HonkLogo, url: 'https://github.com/Glassyiris/honk' }
    case Core.Dae:
      return { logo: DaeLogo, url: 'https://github.com/daeuniverse/dae' }
    default:
      return {
        logo: MetacubexLogo,
        url: MIHOMO_CHANNEL[mihomo.value?.[0] ?? MIHOMO.Meta].url,
      }
  }
})

export const mihomo = computed<[MIHOMO, string] | undefined>(() => {
  if (core.value !== Core.Mihomo) return undefined

  const match = /(alpha-smart|alpha|beta|meta)-?(\w+)/.exec(version.value)
  switch (match?.[1]) {
    case 'alpha':
      return [MIHOMO.Alpha, match[2] ?? version.value]
    case 'alpha-smart':
      return [MIHOMO.Smart, match[2] ?? version.value]
    case 'meta':
      return [MIHOMO.Meta, match[2] ?? version.value]
    default:
      return [MIHOMO.Meta, version.value]
  }
})

export const restartCore = () => driver().system.restartCore()

export const upgradeCore = () => driver().system.upgradeCore()

export const upgradeUI = () => driver().system.upgradeUI()

const probeBackendVersion = async (backend: Backend) => {
  const startAt = Date.now()
  let info

  try {
    info = await driver().system.fetchVersion()
  } catch (e) {
    if (activeBackend.value?.uuid === backend.uuid) {
      backendProbe.value = {
        uuid: backend.uuid,
        status: 'failed',
        latency: 0,
        message: getRequestErrorMessage(e),
      }
    }
    throw e
  }

  if (activeBackend.value?.uuid !== backend.uuid) return

  version.value = info.version
  core.value = detectCore(version.value)

  if (backend.type === 'dae') {
    await fetchCapabilities()
  }

  backendProbe.value = {
    uuid: backend.uuid,
    status: 'connected',
    latency: Date.now() - startAt,
    message: '',
  }

  if (!can('coreUpdateCheck') || !checkUpgradeCore.value || backend.disableUpgradeCore) return

  const available = await fetchIsCoreUpdateAvailable(info.build_id)
  if (
    activeBackend.value?.uuid !== backend.uuid ||
    !checkUpgradeCore.value ||
    backend.disableUpgradeCore
  )
    return
  isCoreUpdateAvailable.value = available

  if (isCoreUpdateAvailable.value && autoUpgradeCore.value) {
    upgradeCore().catch(() => {})
  }
}

let probe: Promise<void> = Promise.resolve()

export const coreReady = async () => {
  await nextTick()
  await probe
}

export const probeActiveBackend = () => {
  const backend = activeBackend.value

  resetCore()
  resetCapabilities()
  version.value = ''
  isCoreUpdateAvailable.value = false
  backendProbe.value = backend
    ? { uuid: backend.uuid, status: 'probing', latency: 0, message: '' }
    : undefined

  probe = backend ? probeBackendVersion(backend).catch(() => {}) : Promise.resolve()
  return probe
}

const fetchIsCoreUpdateAvailable = async (buildId?: string) => {
  const versionNumber = mihomo.value?.[1] ?? version.value
  const channel = mihomo.value?.[0] ?? MIHOMO.Meta
  const { name, body, assets } = await fetchWithLocalCache<{
    name: string
    body?: string
    assets: { name: string }[]
  }>(
    MIHOMO_CHANNEL[channel].check_update_url,
    buildId ? `${versionNumber}:${buildId}` : versionNumber,
  )

  if (channel === MIHOMO.Alpha) {
    const files = new Set(assets.map((asset) => asset.name))
    if (
      !/^alpha-[0-9a-f]{7,40}$/.test(name) ||
      !files.has(`mihomo-windows-amd64-v3-${name}.zip`) ||
      !files.has('SHA256SUMS') ||
      !files.has('version.txt') ||
      assets.some((asset) => /^(pending|previous)-/.test(asset.name))
    )
      return false

    // Legacy backends only expose the upstream version. Never force their updater.
    if (!buildId) return name !== `alpha-${versionNumber}`
    const remote = body?.match(
      /\[Build\]\(https:\/\/github\.com\/iUser-eX\/mihomo\/actions\/runs\/(\d+)\/attempts\/(\d+)\)/,
    )
    if (!remote || !/^\d+\.\d+$/.test(buildId)) return false
    const [run, attempt] = buildId.split('.').map(Number)
    return Number(remote[1]) > run || (Number(remote[1]) === run && Number(remote[2]) > attempt)
  }

  return !assets.some(({ name }) => name.includes(versionNumber))
}

export const checkUIUpdate = async () => {
  const release = await fetchWithLocalCache<{
    tag_name: string
    name: string
    prerelease: boolean
    assets: { name: string; state: string }[]
  }>(
    'https://api.github.com/repos/iUser-eX/zashboard/releases/tags/Prerelease-Alpha',
    __COMMIT_ID__,
  )

  const files = release.assets.filter((file) => file.state === 'uploaded').map((file) => file.name)
  isUIUpdateAvailable.value =
    release.prerelease &&
    release.tag_name === 'Prerelease-Alpha' &&
    /^v\d+\.\d+\.\d+-alpha-[a-f0-9]{7,40}$/.test(release.name) &&
    release.assets.length === 3 &&
    files.includes('dist.zip') &&
    files.includes('dist-no-fonts.zip') &&
    files.includes('SHA256SUMS') &&
    release.name !== `v${zashboardVersion.value}-${__COMMIT_ID__}`

  if (isUIUpdateAvailable.value && autoUpgradeDashboard.value) {
    upgradeUI().catch(() => {})
  }
}
