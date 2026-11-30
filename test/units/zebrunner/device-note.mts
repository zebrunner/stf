// Fork (Zebrunner): the notes of the devices, lib/util/zebrunner-device-note.ts: an admin or the
// user of the device sets one on the websocket (device.note), a clean text
import util from 'node:util'

import {expect} from 'chai'

import deviceNote, {
  DEVICE_NOTE_MAX_LENGTH, cleanDeviceNote, deviceNoteHandler, mayNoteDevice, type NotedDevice
} from '../../../lib/util/zebrunner-device-note.js'
import {nodeDeviceUpdate} from '../../../lib/units/api/controllers/zebrunner-nodes.js'

var ADMIN = {email: 'admin@example.com', privilege: 'admin'}
var OWNER = {email: 'owner@example.com', privilege: 'user'}
var OTHER = {email: 'other@example.com', privilege: 'user'}

describe('zebrunner: device notes', function() {
  describe('cleanDeviceNote', function() {
    it('should keep a text and trim it', function() {
      expect(cleanDeviceNote('  rack 3, cable <b>loose</b> & "flaky" ')).to.equal(
        'rack 3, cable <b>loose</b> & "flaky"'
      )
      expect(cleanDeviceNote('')).to.equal('')
      expect(cleanDeviceNote('Ünïcödé 🙂 日本')).to.equal('Ünïcödé 🙂 日本')
    })

    it('should drop the control characters and the bidirectional overrides', function() {
      expect(cleanDeviceNote('a\u0000b\u0007c\u001bd\u007fe\u0085f')).to.equal('abcdef')
      expect(cleanDeviceNote('line 1\r\nline 2\tend')).to.equal('line 1  line 2 end')
      expect(cleanDeviceNote('safe\u202egpj.exe\u202c \u2066x\u2069')).to.equal('safegpj.exe x')
    })

    it('should refuse a note that is not a string or longer than the limit', function() {
      expect(DEVICE_NOTE_MAX_LENGTH).to.equal(2000)
      expect(cleanDeviceNote('x'.repeat(2000))).to.have.length(2000)
      expect(cleanDeviceNote('x'.repeat(2001))).to.equal(null)
      var absent = ({} as {note?: string}).note
      ;[null, absent, 5, {}, ['a']].forEach(function(value) {
        expect(cleanDeviceNote(value), String(value)).to.equal(null)
      })
    })
  })

  describe('mayNoteDevice', function() {
    it('should let an admin and the user of the device set its note', function() {
      var used = {owner: {email: OWNER.email}}
      expect(mayNoteDevice(ADMIN, used)).to.equal(true)
      expect(mayNoteDevice(OWNER, used)).to.equal(true)
      expect(mayNoteDevice(OTHER, used)).to.equal(false)
      expect(mayNoteDevice(ADMIN, {owner: null})).to.equal(true)
      expect(mayNoteDevice(OWNER, {owner: null})).to.equal(false)
      expect(mayNoteDevice(OWNER, {})).to.equal(false)
      expect(mayNoteDevice(ADMIN, null)).to.equal(false)
      expect(mayNoteDevice({email: OWNER.email}, used)).to.equal(true)
    })
  })

  describe('deviceNoteHandler', function() {
    var devices: Record<string, NotedDevice>
      , notes: Array<[string, string]>
      , changes: string[]
      , warnings: string[]
      , errors: unknown[]
    var log = {
      warn(...args: unknown[]) {
        warnings.push(util.format(...(args as [string, ...unknown[]])))
      }
    , error(...args: unknown[]) {
        errors.push(args)
      }
    }
    var failWrite = false
    var db = {
      loadDeviceBySerial(serial: string) {
        return Promise.resolve(devices[serial] || null)
      }
    , setDeviceNote(serial: string, note: string) {
        if (failWrite) {
          return Promise.reject(new Error('database down'))
        }
        notes.push([serial, note])
        return Promise.resolve()
      }
    }

    beforeEach(function() {
      devices = {used: {owner: {email: OWNER.email}}, free: {owner: null}}
      notes = []
      changes = []
      warnings = []
      errors = []
      failWrite = false
    })

    function send(user: {email: string, privilege: string}, data: unknown) {
      return deviceNoteHandler(log, user, db, function(serial) {
        changes.push(serial)
      })(data)
    }

    it('should store the note of the user of the device and broadcast it', async function() {
      await send(OWNER, {serial: 'used', note: ' broken\u0000 screen '})
      expect(notes).to.eql([['used', 'broken screen']])
      expect(changes).to.eql(['used'])
      expect(warnings).to.eql([])
    })

    it('should store the note of an admin on any device', async function() {
      await send(ADMIN, {serial: 'used', note: 'admin note'})
      await send(ADMIN, {serial: 'free', note: 'spare'})
      expect(notes).to.eql([['used', 'admin note'], ['free', 'spare']])
      expect(changes).to.eql(['used', 'free'])
    })

    it('should refuse the note of another user, logged without the note', async function() {
      await send(OTHER, {serial: 'used', note: 'secret text'})
      await send(OWNER, {serial: 'free', note: 'x'})
      await send(OWNER, {serial: 'unknown', note: 'x'})
      expect(notes).to.eql([])
      expect(changes).to.eql([])
      expect(warnings).to.eql([
        'Refused the note of device used to other@example.com: neither an admin nor the user of ' +
          'the device'
      , 'Refused the note of device free to owner@example.com: neither an admin nor the user of ' +
          'the device'
      , 'Refused the note of device unknown to owner@example.com: unknown device'
      ])
      expect(warnings.join('\n')).not.to.include('secret text')
    })

    it('should refuse a malformed or too long note', async function() {
      await send(ADMIN, {serial: 'used', note: 'x'.repeat(DEVICE_NOTE_MAX_LENGTH + 1)})
      await send(ADMIN, {serial: 'used', note: {html: '<b>'}})
      await send(ADMIN, {serial: 5, note: 'x'})
      await send(ADMIN, null)
      await send(ADMIN, 'used')
      expect(notes).to.eql([])
      expect(warnings).to.have.length(5)
    })

    it('should log a failed write and broadcast nothing', async function() {
      failWrite = true
      await send(OWNER, {serial: 'used', note: 'x'})
      expect(changes).to.eql([])
      expect(errors).to.have.length(1)
    })

    it('should export the helpers', function() {
      expect(deviceNote.deviceNoteHandler).to.equal(deviceNoteHandler)
    })
  })

  describe('the note of a node', function() {
    it('should cut and clean the note a node sets on its device', function() {
      expect(nodeDeviceUpdate({note: 'Appium\u0000 failed\n'})).to.eql({
        note: 'Appium failed', unhealthy: false
      })
      expect(nodeDeviceUpdate({note: 'x'.repeat(5000)})!.note).to.have.length(2000)
    })
  })
})
