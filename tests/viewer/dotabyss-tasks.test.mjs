import assert from 'node:assert/strict'
import test from 'node:test'

import {
  pendingTaskProgress,
  taskNavigation,
  taskRangeText,
  taskTitle,
} from '../../viewer/app/games/dotabyss/dotabyss-tasks.js'

/**
 * 造一条任务快照。
 * @param {string} id - 任务 id。
 * @param {string} state - 任务状态。
 * @returns {object} 任务。
 */
function task(id, state) {
  return { id, game: 'dotabyss', state }
}

test('pendingTaskProgress 等待未结束任务', () => {
  const progress = pendingTaskProgress(
    new Set(['a', 'b']),
    [task('a', 'done'), task('b', 'running')],
  )
  assert.deepEqual(progress, { waiting: true, done: true, finished: ['a'] })
})

test('pendingTaskProgress 全部完成后要求重载', () => {
  const progress = pendingTaskProgress(
    new Set(['a', 'b']),
    [task('a', 'done'), task('b', 'done')],
  )
  assert.deepEqual(progress, { waiting: false, done: true, finished: ['a', 'b'] })
})

test('pendingTaskProgress 失败与取消不算完成', () => {
  const progress = pendingTaskProgress(
    new Set(['a', 'b']),
    [task('a', 'failed'), task('b', 'cancelled')],
  )
  assert.deepEqual(progress, { waiting: false, done: false, finished: ['a', 'b'] })
})

test('pendingTaskProgress 不在列表里的任务继续等', () => {
  const progress = pendingTaskProgress(['a', 'missing'], [task('a', 'done')])
  assert.deepEqual(progress, { waiting: true, done: true, finished: ['a'] })
})

test('pendingTaskProgress 接受数字 id 与空输入', () => {
  assert.deepEqual(pendingTaskProgress([1], [{ id: 1, state: 'done' }]), {
    waiting: false,
    done: true,
    finished: ['1'],
  })
  assert.deepEqual(pendingTaskProgress([], []), { waiting: false, done: false, finished: [] })
})

const archive = {
  main: [{
    title: '主线第一章',
    stories: [{ key: 'mas_1001001' }, { key: 'mas_1001002' }],
  }],
  side: [],
  characters: [
    {
      id: '1100001',
      name: '角色甲',
      roster: {
        art_id: '100401000',
        skins: [{ variants: { G: { art_id: '100401000G' } } }],
        live2d: [{ id: 'l2d_10040100012' }],
        voiceGroups: ['outv_100401000'],
      },
      stories: [{ key: 'hmn_10040100001' }, { key: 'hmr_10040100011' }],
    },
    {
      id: '1100002', name: '角色乙',
      roster: { art_id: '100402000', skins: [], live2d: [], voiceGroups: ['outv_100402000'] },
      stories: [{ key: 'hmn_10040200001' }],
    },
  ],
}

test('taskTitle:唯一角色或章节显示名称,多目标任务只保留类型', () => {
  assert.equal(taskTitle({ scope: { kinds: ['voice'], groups: ['outv_100401000'] } }, { archive }), '语音 · 角色甲')
  assert.equal(taskTitle({ scope: { story_keys: ['mas_1001001', 'mas_1001002'] } }, { archive }), '剧情 · 主线第一章')
  assert.equal(taskTitle({ scope: { story_keys: ['hmn_10040100001'] } }, { archive }), '剧情 · 角色甲')
  assert.equal(taskTitle({ scope: { kinds: ['voice'], groups: ['outv_100401000', 'outv_100402000'] } }, { archive }), '语音')
  assert.equal(taskTitle({ scope: { kinds: ['charastand'], groups: ['unknown-group'] } }, { archive }), '立绘')
  assert.equal(taskTitle({ scope: { kinds: ['voice'], groups: ['unknown100401000group'] } }, { archive }), '语音')
  assert.equal(taskTitle({ scope: { game: 'dotabyss', action: 'repair' } }, { archive }), '修复资源')
})

test('taskRangeText:下载任务隐藏技术组名,更新与清单保留范围', () => {
  assert.equal(taskRangeText({ scope: { groups: ['hmn_10040100001'], story_keys: ['hmn_10040100001'] } }), '范围 1 段剧情')
  assert.equal(taskRangeText({ scope: { kinds: ['voice'], groups: ['hmn_10040100001', 'outv_100401000'] } }), '范围 2 项')
  assert.equal(taskRangeText({ scope: { prefixes: ['hmn_100401000', 'outv_100401000'] } }), '范围 2 类资源')
  assert.equal(taskRangeText({ scope: { action: 'update', update_mode: 'light' } }), '范围 基础资料')
  assert.equal(taskRangeText({ scope: { action: 'update', update_mode: 'full' } }), '范围 完整资源')
  assert.equal(taskRangeText({ scope: { action: 'refresh_index' } }), '范围 官方清单')
})

test('taskNavigation:完成目标使用页面已有角色或剧情路由', () => {
  assert.deepEqual(taskNavigation({ scope: { groups: ['outv_100401000'] } }, { archive }), {
    kind: 'character', name: '角色甲', path: '/characters/1100001', characterId: '1100001',
  })
  assert.deepEqual(taskNavigation({ scope: { story_keys: ['mas_1001002'] } }, { archive }), {
    kind: 'story', name: '主线第一章', path: '/main', arc: 'main', chapterIndex: 0, episodeIndex: 1,
  })
  assert.deepEqual(taskNavigation({ scope: { story_keys: ['hmn_10040100001'] } }, { archive }), {
    kind: 'story', name: '角色甲', path: '/characters/1100001', characterId: '1100001', storyIndex: 0,
  })
  assert.equal(taskNavigation({ scope: { groups: ['unknown-group'] } }, { archive }), null)
  assert.equal(taskNavigation({ scope: { groups: ['unknown100401000group'] } }, { archive }), null)
})
