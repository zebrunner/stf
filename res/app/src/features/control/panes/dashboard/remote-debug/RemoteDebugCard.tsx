import {useEffect, useEffectEvent, useState} from 'react'
import {Alert, Button, Loader, Text, TextInput} from '@mantine/core'
import {IconAlertTriangle, IconBug, IconPlayerPlay, IconPlayerStop} from '@tabler/icons-react'
import type {Control} from '@/core/control'
import {createDeviceStore} from '@/core/device-store'
import {useSocketEvent} from '@/core/socket'
import type {Device} from '@/core/devices/types'
import {useTranslation} from '@/core/i18n'
import {CopyButton} from '@/ui/CopyButton'
import {errorMessage} from '@/ui/modals'
import {usePlatform} from '@/ui/modes'
import {notifyFailure} from '@/ui/notify'
import {WidgetCard} from '@/ui/WidgetCard'
import classes from '../Dashboard.module.css'

// Fork (Zebrunner): what the device tells about its remote debug (ZEBRUNNER.md#remote-debug): TLS and the
// addresses it accepts connections from
interface RemoteDebugInfo {
  tls?: boolean
  allowlist?: boolean
  addresses?: string[]
}

const remoteDebugStore = createDeviceStore<{
  url: string | null
  stoppedControl: Control | null
  info: RemoteDebugInfo | null
}>({
  url: null
  , stoppedControl: null
  , info: null
})

export function RemoteDebugCard({device, control}: {device: Device, control: Control}) {
  const {t} = useTranslation()
  const [platform] = usePlatform()
  const serial = device.serial
  const state = remoteDebugStore.useValue(serial)
  const [starting, setStarting] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refused, setRefused] = useState<string | null>(null)
  const stopped = state.stoppedControl === control
  const info = stopped ? null : state.info
  const url: string | null = stopped ? null : state.url ?? device.remoteConnectUrl ?? null
  const debugCommand = url ? `adb connect ${url}` : ''
  const hint = platform === 'native' ?
    t('Run the following on your command line to debug the device from your IDE') :
    t('Run the following on your command line to debug the device from your Browser')

  function start() {
    setStarting(true)
    setError(null)
    setRefused(null)
    control.startRemoteConnect()
      .then((result) => remoteDebugStore.set(serial, {
        url: result.lastData
        , stoppedControl: null
        , info: result.body && typeof result.body === 'object' ? result.body as RemoteDebugInfo : null
      }))
      .catch((reason: unknown) => setError(errorMessage(reason)))
      .finally(() => setStarting(false))
  }

  function stop() {
    setStopping(true)
    control.stopRemoteConnect()
      .then(() => remoteDebugStore.set(serial, {url: null, stoppedControl: control, info: null}))
      .catch(notifyFailure)
      .finally(() => setStopping(false))
  }

  // Fork (Zebrunner): adb only says that it failed to connect, the device tells why
  useSocketEvent('device.connect.refused', (data: {serial?: string, address?: string}) => {
    if (data && data.serial === serial && typeof data.address === 'string') {
      setRefused(data.address)
    }
  })

  const allowed = info && info.allowlist ? (info.addresses || []).join(', ') : ''

  const startUnlessStoppedBy = useEffectEvent((target: Control) => {
    if (remoteDebugStore.get(serial).stoppedControl !== target) {
      start()
    }
  })

  useEffect(() => {
    startUnlessStoppedBy(control)
  }, [control])

  return (
    <WidgetCard
      className='stf-remote-debug'
      icon={IconBug}
      color='green'
      title={t('Remote debug')}
      help={{topic: 'Remote-Debug', tooltip: hint}}
      actions={url ?
        (
          <Button
            size='compact-xs'
            color='red'
            variant='subtle'
            leftSection={<IconPlayerStop size={14} />}
            loading={stopping}
            onClick={stop}
          >
            {t('Stop')}
          </Button>
        ) :
        (
          <Button
            size='compact-xs'
            variant='subtle'
            leftSection={<IconPlayerPlay size={14} />}
            loading={starting}
            onClick={start}
          >
            {t('Start')}
          </Button>
        )}
    >
      <TextInput
        readOnly
        value={debugCommand}
        placeholder='adb connect ...'
        classNames={{input: `remote-debug-textarea ${classes.monoInput}`}}
        onFocus={(event) => event.currentTarget.select()}
        leftSection={starting && !url ? <Loader size='xs' /> : undefined}
        rightSection={<CopyButton value={debugCommand} />}
        rightSectionWidth={40}
      />
      {error && (
        <Alert mt='sm' color='red' variant='light' icon={<IconAlertTriangle size={18} />} title={t('Oops!')}>
          {error}
        </Alert>
      )}
      {url && refused && (
        <Alert
          mt='sm'
          color='orange'
          variant='light'
          icon={<IconAlertTriangle size={18} />}
          title={t('Connection refused')}
          className='stf-remote-debug-refused'
        >
          {t(
            'A connection from {{address}} was refused: the device accepts connections from your ' +
            'addresses only ({{allowed}}). Run adb on the network of this browser, or ask the ' +
            'administrator to allow your network.'
            , {address: refused, allowed: allowed || t('none')}
          )}
        </Alert>
      )}
      <Text size='xs' c='dimmed' mt='xs'>{hint}</Text>
      {url && info && (info.allowlist || info.tls) && (
        <Text size='xs' c='dimmed' mt={4} className='stf-remote-debug-info'>
          {info.allowlist ?
            t('Accepts connections from {{addresses}} only.', {addresses: allowed || t('none')}) :
            ''}
          {info.allowlist && info.tls ? ' ' : ''}
          {info.tls ? t('Encrypted with TLS (adb of platform-tools 30 or later).') : ''}
        </Text>
      )}
    </WidgetCard>
  )
}
