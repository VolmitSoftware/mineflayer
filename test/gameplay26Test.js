/* eslint-env mocha */
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')

function createBot (version = '26.4') {
  const bot = new EventEmitter()
  bot.version = version
  bot.registry = require('prismarine-registry')(version)
  bot.supportFeature = bot.registry.supportFeature
  bot.protocolVersion = bot.registry.version.version
  bot._client = new EventEmitter()
  bot.writes = []
  bot._client.write = (name, data) => bot.writes.push({ name, data })
  bot.getControlState = () => false
  bot._nextSequence = () => 1
  return bot
}

function decodeWrites (bot) {
  const mc = require('minecraft-protocol')
  const options = { state: 'play', version: bot.version }
  const serializer = mc.createSerializer({ ...options, isServer: false })
  const parser = mc.createDeserializer({ ...options, isServer: true })
  return bot.writes.map(({ name, data }) => {
    const encoded = serializer.createPacketBuffer({ name, params: data })
    return parser.parsePacketBuffer(encoded).data.params
  })
}

describe('26.4 gameplay packets', () => {
  it('tracks batched relative movement, absolute head rotation and LP velocity', () => {
    const bot = createBot()
    require('../lib/plugins/entities')(bot)
    const id = 7
    bot._client.emit('sync_entity_position', {
      entityId: id,
      positionType: 'stepped',
      steps: [{ x: 0, y: 40, z: -8 }, { x: 1.00001, y: 40.12501, z: -7.25 }],
      yaw: 0,
      pitch: 0,
      headYaw: 90,
      onGround: true
    })
    const entity = bot.entities[id]
    assert.equal(entity.headYaw, Math.PI / 2)
    bot._client.emit('entity_move_look', {
      entityId: id, yaw: 0, pitch: 0, move: { onGround: false, startImmediately: true, steps: [{ dX: 1024, dY: 0, dZ: -2048 }, { dX: -512, dY: 0, dZ: 0 }] }
    })
    assert.deepEqual(entity.position, new Vec3(1.125, 40.12501, -7.75))
    assert.equal(entity.onGround, false)
    bot._client.emit('entity_velocity', { entityId: id, velocity: { x: 0.125, y: 0.5, z: 0 } })
    assert.deepEqual(entity.velocity, new Vec3(0.125, 0.5, 0))
    bot.attack(entity)
    assert.deepEqual(bot.writes, [{ name: 'attack', data: { entityId: id } }, { name: 'punch', data: {} }])
    let swung
    bot.on('entitySwingArm', entity => { swung = entity })
    bot._client.emit('swing_animation', { entityId: id, hand: 'main_hand' })
    assert.equal(swung, entity)
  })

  it('uses the off hand to place against a face without sending a left click', async () => {
    const bot = createBot()
    bot.inventory = { slots: { 45: { count: 1 } } }
    require('../lib/plugins/generic_place')(bot)
    const position = new Vec3(10, 64, -4)
    await bot._genericPlace({ position }, new Vec3(0, 1, 0), { offhand: true, forceLook: 'ignore', swingArm: 'left' })
    assert.deepEqual(bot.writes, [{
      name: 'block_place',
      data: { location: position, direction: 1, hand: 1, cursorX: 0.5, cursorY: 1, cursorZ: 0.5, insideBlock: false, sequence: 1, worldBorderHit: false }
    }])
  })

  it('acknowledges the latest teleport with its resolved position and rotation', async () => {
    const bot = createBot()
    bot._client.state = 'play'
    bot.entity = { position: new Vec3(0, 64, 0), velocity: new Vec3(0, 0, 0), yaw: 0, pitch: 0 }
    require('../lib/plugins/physics')(bot, { physicsEnabled: false })
    try {
      const moved = new Promise(resolve => bot.once('forcedMove', resolve))
      bot._client.emit('position', { teleportId: 6, x: 10, y: 80, z: -5, dx: 1, dy: 0, dz: 0, yaw: 90, pitch: 0, flags: {} })
      bot._client.emit('position', { teleportId: 7, x: 2, y: 81, z: 1, dx: 0.25, dy: 0, dz: 0, yaw: 45, pitch: 10, flags: { x: true, z: true, yaw: true, dx: true } })
      await moved
      assert.deepEqual(bot.writes, [{ name: 'teleport_confirm', data: { teleportId: 7, x: 12, y: 81, z: -4, yRot: 135, xRot: 10 } }])
      assert.deepEqual(decodeWrites(bot), [bot.writes[0].data])
      assert.deepEqual(bot.entity.velocity, new Vec3(1.25, 0, 0))
    } finally {
      bot.emit('end')
    }
  })

  it('uses native destroy and release actions while keeping older action ids', () => {
    const ids = require('../lib/playerActionIds').getPlayerActionIds
    assert.deepEqual(ids(createBot()), { start: 0, abort: 2, finish: 3, releaseUseItem: 6 })
    assert.deepEqual(ids(createBot('26.1')), { start: 0, abort: 1, finish: 2, releaseUseItem: 5 })
  })

  it('writes the front and back sign text slots', () => {
    const bot = createBot()
    require('../lib/plugins/blocks')(bot, {})
    const block = { position: new Vec3(0, 70, 0) }
    bot.updateSign(block, 'front')
    bot.updateSign(block, 'back', true)
    assert.deepEqual(decodeWrites(bot).map(data => [data.signTextSlot, data.text1, data.text4]), [[1, 'front', ''], [0, 'back', '']])
  })

  it('renders a system message and an action bar from the protocol client', () => {
    const bot = createBot()
    require('../lib/plugins/chat')(bot, {})
    const messages = []
    bot.on('messagestr', (message, position) => messages.push([message, position]))
    bot._client.emit('systemChat', { positionId: 1, formattedMessage: '{"text":"Hello"}' })
    bot._client.emit('systemChat', { positionId: 2, formattedMessage: '{"text":"Selected"}' })
    assert.deepEqual(messages, [['Hello', 'system'], ['Selected', 'game_info']])
  })

  it('uses the world-clock registry outside the overworld and advances long ticks', () => {
    const bot = createBot()
    bot.game = { dimension: 'the_nether' }
    require('../lib/plugins/time')(bot)
    bot._client.emit('registry_data', { id: 'minecraft:world_clock', entries: [{ key: 'pack:custom' }, { key: 'minecraft:overworld' }] })
    bot._client.emit('update_time', { age: [1, -1], clockUpdates: [{ id: 1, totalTicks: 1n << 54n, rate: 1, partialTick: 0 }] })
    bot.emit('physicsTick')
    assert.equal(bot.time.bigAge, 8589934591n)
    assert.equal(bot.time.bigTime, (1n << 54n) + 1n)
  })

  it('preserves server-supplied cursor components and clears the cursor on an empty update', () => {
    const bot = createBot()
    require('../lib/plugins/inventory')(bot, {})
    const windows = require('prismarine-windows')(bot.registry)
    bot.currentWindow = windows.createWindow(3, 22, 'smithing')
    const Item = require('prismarine-item')(bot.registry)
    const item = new Item(bot.registry.itemsByName.iron_pickaxe.id, 1)
    item.components.push({ type: 'damage', data: 3 })
    bot._client.emit('set_cursor_item', { contents: Item.toNotch(item) })
    assert.equal(bot.currentWindow.selectedItem, bot.inventory.selectedItem)
    assert.deepEqual(bot.inventory.selectedItem.components, item.components)
    assert.equal(typeof Item.toHashedNotch(bot.inventory.selectedItem).components[0].hash, 'number')
    bot._client.emit('set_cursor_item', { contents: Item.toNotch(null) })
    assert.equal(bot.inventory.selectedItem, null)
    assert.equal(bot.currentWindow.selectedItem, null)
  })
})
