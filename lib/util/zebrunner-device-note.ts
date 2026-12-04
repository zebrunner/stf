/**
* Fork (Zebrunner): the note of a device (the column Notes of the device list), which every user
* sees. Upstream let any signed-in user set the note of any device over the websocket
* (device.note), broadcast to every client. A note is set by:
* - an admin of STF, on any device (the websocket, PUT /api/v1/devices/{serial});
* - the user who uses the device now, on that device (the websocket);
* - an enrolled node, on its own devices (PUT /api/v1/nodes/self/devices/{serial}).
* A note is text: at most DEVICE_NOTE_MAX_LENGTH characters, without the control characters and the
* bidirectional overrides of Unicode (a note that reads otherwise than it is written), trimmed. The
* UI renders it as text (React escapes it), never as HTML.
**/

export const DEVICE_NOTE_MAX_LENGTH = 2000
// the C0 and C1 controls (a line break or a tab is a space) and the bidirectional embeddings,
// overrides and isolates
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g

// cleanDeviceNote <value>: the note to store, null for a value that is not a string or is longer
// than DEVICE_NOTE_MAX_LENGTH
export function cleanDeviceNote(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > DEVICE_NOTE_MAX_LENGTH) {
    return null
  }
  return value.replace(UNSAFE, function(char) {
    return /[\t\n\r]/.test(char) ? ' ' : ''
  }).trim()
}

export interface NoteUser {
  email: string
  privilege?: string
}

export interface NotedDevice {
  owner?: {email?: string} | null
}

// mayNoteDevice <user> <device>: whether the user sets the note of the device on the websocket: an
// admin, or the user who uses it now
export function mayNoteDevice(user: NoteUser, device: NotedDevice | null): boolean {
  if (!device) {
    return false
  }
  return user.privilege === 'admin' || Boolean(device.owner && device.owner.email === user.email)
}

export interface NoteDb {
  loadDeviceBySerial(serial: string): PromiseLike<NotedDevice | null>
  setDeviceNote(serial: string, note: string): PromiseLike<unknown>
}

export interface NoteLog {
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

// deviceNoteHandler <log> <user> <db> <changed>: the listener of the websocket event device.note
// ({serial, note}) of a user: it stores the clean note when the user may set it and calls changed
// with the serial then (the broadcast of the change); a refusal is logged, the client gets nothing
export function deviceNoteHandler(
  log: NoteLog
, user: NoteUser
, db: NoteDb
, changed: (serial: string) => unknown
) {
  return function(data: unknown): Promise<void> {
    const fields = data && typeof data === 'object' ? data as Record<string, unknown> : {}
    if (typeof fields.serial !== 'string' || !fields.serial) {
      log.warn('Refused a device note of %s: no serial', user.email)
      return Promise.resolve()
    }
    const serial = fields.serial
    const note = cleanDeviceNote(fields.note)
    if (note === null) {
      log.warn(
        'Refused the note of device %s to %s: not a text of at most %d characters'
      , serial
      , user.email
      , DEVICE_NOTE_MAX_LENGTH
      )
      return Promise.resolve()
    }
    return Promise.resolve(db.loadDeviceBySerial(serial))
      .then(function(device): PromiseLike<unknown> | null {
        if (!mayNoteDevice(user, device)) {
          log.warn(
            'Refused the note of device %s to %s: %s'
          , serial
          , user.email
          , device ? 'neither an admin nor the user of the device' : 'unknown device'
          )
          return null
        }
        return Promise.resolve(db.setDeviceNote(serial, note)).then(function() {
          return changed(serial)
        })
      })
      .then(function() {
        // the change is broadcast by changed
      }, function(err) {
        log.error('Unable to set the note of device %s', serial, err)
      })
  }
}

export default {
  DEVICE_NOTE_MAX_LENGTH
, cleanDeviceNote
, deviceNoteHandler
, mayNoteDevice
}
