import test from 'node:test'
import assert from 'node:assert/strict'
import {
  bareUserId,
  isSelfMessage,
  normalizeUserId,
  parseDecodedMessage,
} from '../lib/im.js'

test('normalizes primitive, array and object user ids without hard-coded accounts', () => {
  assert.equal(normalizeUserId('123456789@goofish'), '123456789@goofish')
  assert.equal(normalizeUserId(['ignored', '123456789@goofish']), '123456789@goofish')
  assert.equal(normalizeUserId({ uid: '987654321@goofish' }), '987654321@goofish')
  assert.equal(bareUserId({ 0: '987654321@goofish' }), '987654321')
  assert.equal(normalizeUserId({ nickname: 'not-an-id' }), '')
})

test('filters the dynamically identified current account only', () => {
  const currentAccount = '111111111'
  const buyerA = '222222222@goofish'
  const buyerB = '333333333@goofish'

  assert.equal(isSelfMessage({ senderId: ['x', `${currentAccount}@goofish`] }, currentAccount), true)
  assert.equal(isSelfMessage({ senderId: { uid: buyerA } }, currentAccount), false)
  assert.equal(isSelfMessage({ senderId: { uid: buyerB } }, currentAccount), false)
  assert.equal(isSelfMessage({ receiverId: `${currentAccount}@goofish` }, currentAccount), false)
})

test('parses the protocol body positions documented by goofish-client', () => {
  const current = '444444444@goofish'
  const peer = '555555555@goofish'
  const decoded = [null, [
    null,
    ['tag', current],
    ['tag', peer],
    'message-1',
    null,
    '1700000000000',
    { 1: 101, 3: { 2: 'hello' } },
    null,
    null,
    null,
    { sessionType: '1' },
  ]]
  const parsed = parseDecodedMessage(decoded)
  assert.equal(parsed.senderId, current)
  assert.equal(parsed.receiverId, peer)
  assert.equal(parsed.messageId, 'message-1')
  assert.equal(parsed.text, 'hello')
  assert.equal(isSelfMessage(parsed, '444444444'), true)
  assert.equal(isSelfMessage(parsed, '666666666'), false)
})

test('never leaks [object Object] as a sender label', () => {
  const sender = normalizeUserId({ uid: '777777777@goofish' })
  assert.equal(sender, '777777777@goofish')
  assert.notEqual(sender, '[object Object]')
})
