import { describe, expect, test } from 'claude-code/testing'

import {
  EMPTY_VIEW,
  DEFAULT_SETTINGS,
  applyReading,
  compactInstructions,
  fileLink,
  appendFromWrite,
  resumePrompt,
  isCompactUnavailable,
  isReminderShown,
  parseCommand,
  parseReport,
  readingOf,
  tiersFor,
} from '../hooks/logic'

describe('tiers', () => {
  test('75 announces 75, 85, 90, 95', () => {
    expect(tiersFor(75)).toEqual([75, 85, 90, 95])
  })
  test('a low test threshold keeps the fixed tiers above it', () => {
    expect(tiersFor(10)).toEqual([10, 85, 90, 95])
  })
  test('a threshold above 95 is its own only tier', () => {
    expect(tiersFor(97)).toEqual([97])
  })
})

describe('readings', () => {
  test('each tier is announced once', () => {
    let v = EMPTY_VIEW
    const steps: [number, boolean][] = [
      [60, false],
      [76, true],
      [80, false],
      [86, true],
      [88, false],
      [91, true],
      [92, false],
    ]
    for (const [percent, isDue] of steps) {
      const r = applyReading(v, percent, 75)
      expect(r.isNewTier).toBe(isDue)
      v = r.view
    }
    expect(v.notifiedTier).toBe(90)
  })

  test('dropping under the threshold starts the tiers over', () => {
    let v = applyReading(EMPTY_VIEW, 80, 75).view
    v = { ...v, dismissedTier: 75 }
    v = applyReading(v, 20, 75).view
    expect(v.notifiedTier).toBe(null)
    expect(v.dismissedTier).toBe(null)
    expect(applyReading(v, 77, 75).isNewTier).toBe(true)
  })

  test('「稍后」 hides the band until the next tier', () => {
    let v = applyReading(EMPTY_VIEW, 78, 75).view
    expect(isReminderShown(v, DEFAULT_SETTINGS)).toBe(true)
    v = { ...v, dismissedTier: v.tier }
    expect(isReminderShown(v, DEFAULT_SETTINGS)).toBe(false)
    v = applyReading(v, 86, 75).view
    expect(isReminderShown(v, DEFAULT_SETTINGS)).toBe(true)
  })

  test('off hides the band', () => {
    const v = applyReading(EMPTY_VIEW, 90, 75).view
    expect(isReminderShown(v, { ...DEFAULT_SETTINGS, isEnabled: false })).toBe(false)
  })
})

describe('report', () => {
  const answer = [
    '日志写好了。',
    '<<<CONTEXT-GUARD',
    'log: /home/user/project/logs/2026-10-09-a.md',
    'goal：做完 context-guard',
    'pending: 装到 user scope；终端实测',
    'CONTEXT-GUARD>>>',
  ].join('\n')

  test('reads the block', () => {
    expect(parseReport(answer)).toEqual({
      log: '/home/user/project/logs/2026-10-09-a.md',
      goal: '做完 context-guard',
      pending: '装到 user scope；终端实测',
    })
  })

  test('takes the last block and strips backticks', () => {
    const two = `${answer}\n<<<CONTEXT-GUARD\nlog: \`/tmp/b.md\`\nCONTEXT-GUARD>>>`
    expect(parseReport(two)?.log).toBe('/tmp/b.md')
  })

  test('no block or a relative path is no report', () => {
    expect(parseReport('写好了')).toBe(null)
    expect(parseReport('<<<CONTEXT-GUARD\nlog: logs/a.md\nCONTEXT-GUARD>>>')).toBe(null)
  })

  test('reads Windows drive and UNC paths, with either line ending', () => {
    const report = (log: string, eol: string) => parseReport(['<<<CONTEXT-GUARD', `log: ${log}`, 'goal: g', 'CONTEXT-GUARD>>>'].join(eol))
    for (const eol of ['\n', '\r\n']) {
      for (const log of ['E:\\proj\\logs\\2026-12-20 工作日志.md', 'E:/proj/logs/a.md', '\\\\host\\share\\a.md']) {
        expect(report(log, eol)).toEqual({ log, goal: 'g', pending: '（未给出）' })
      }
      for (const log of ['logs\\a.md', 'E:a.md']) expect(report(log, eol)).toBe(null)
    }
  })

  test('the compaction names the log path', () => {
    const r = parseReport(answer)
    expect(r).not.toBe(null)
    if (r) expect(compactInstructions(r)).toContain(r.log)
  })
})

describe('command', () => {
  test('parses each form', () => {
    expect(parseCommand('')).toEqual({ kind: 'status' })
    expect(parseCommand('threshold 10')).toEqual({ kind: 'threshold', value: 10 })
    expect(parseCommand('off')).toEqual({ kind: 'enable', isEnabled: false })
    expect(parseCommand('on')).toEqual({ kind: 'enable', isEnabled: true })
    expect(parseCommand('intercept on')).toEqual({ kind: 'intercept', isOn: true })
    expect(parseCommand('reset')).toEqual({ kind: 'reset' })
    expect(parseCommand('resume off')).toEqual({ kind: 'resume', isOn: false })
  })
  test('refuses bad thresholds', () => {
    expect(parseCommand('threshold 0').kind).toBe('error')
    expect(parseCommand('threshold 100').kind).toBe('error')
    expect(parseCommand('threshold abc').kind).toBe('error')
    expect(parseCommand('bogus').kind).toBe('error')
  })
})

describe('compaction refusals', () => {
  test('an SDK session refusal falls back at once, a busy turn does not', () => {
    const sdk =
      'HooksError: context-guard: $.session.compact: not available in a headless (-p / SDK) session yet: compaction here runs inside a turn (a /compact prompt); catch it and carry on'
    expect(isCompactUnavailable(sdk)).toBe(true)
    expect(isCompactUnavailable('HooksError: a turn is running')).toBe(false)
  })
})

describe('resume', () => {
  const path = '/a/b.md'
  const fromNewFile = (text: string) => resumePrompt(text, path, null, { path, offset: 0, text })
  const log = [
    '# 日志',
    '## 总结',
    '做完了一半',
    '## 恢复会话',
    '',
    '> 下次 `/clear` 后粘贴以下内容继续工作：',
    '',
    '请阅读工作日志 /a/b.md 继续工作。',
    '下一步任务：',
    '- 写 README',
  ].join('\n')

  test('sends the recovery section as written, without the paste note', () => {
    const text = fromNewFile(log)
    expect(text.startsWith('请阅读工作日志 /a/b.md 继续工作。\n下一步任务：\n- 写 README')).toBe(true)
    expect(text).not.toContain('粘贴以下内容')
    expect(text).not.toContain('做完了一半')
    expect(text).toContain('按原计划继续执行未完成项')
    expect(text).not.toContain('等我的下一条指令')
  })

  test('keeps the quoted lines that are the log\'s own words', () => {
    const text = fromNewFile(`${log}\n> 约束：不要动 main 分支，只在 dev 上提交`)
    expect(text).toContain('> 约束：不要动 main 分支，只在 dev 上提交')
    expect(text).not.toContain('粘贴以下内容')
  })

  for (const heading of ['## 恢复会话', '## 恢复节（compact）', '### Compact 恢复节（本轮）', '#### 恢复时先看这里']) {
    test(`多次续写取最后一节：${heading}`, () => {
      const text = fromNewFile(`${log}\n${heading}\n本轮目标`)
      expect(text.startsWith('本轮目标\n')).toBe(true)
      expect(text).not.toContain('写 README')
    })
  }

  test('a heading inside a code block does not end the section', () => {
    const text = fromNewFile(`${log}\n\`\`\`bash\n# 先跑测试\nnpm test\n\`\`\`\n- 再提交`)
    expect(text).toContain('# 先跑测试')
    expect(text).toContain('- 再提交')
  })

  test('围栏内的标题不切换恢复节', () => {
    const text = fromNewFile(`${log}\n~~~~md\n~~~\n## 恢复会话\n示例\n~~~~\n- 再提交`)
    expect(text).toContain('- 写 README')
    expect(text).toContain('## 恢复会话\n示例')
    expect(text).toContain('- 再提交')
  })

  test('a new file with copied history and an unknown final handoff sends the pointer', () => {
    expect(fromNewFile(`${log}\n## 最新交接\n### 下次接手\n本轮目标`)).toBe(resumePrompt(null, path))
  })

  test('points at the log when the section is missing or unreadable', () => {
    expect(fromNewFile('# 只有标题')).toContain('/a/b.md')
    const fallback = resumePrompt(null, path)
    expect(resumePrompt(log, path)).toBe(fallback)
    expect(fallback).toContain('末尾的恢复节')
    expect(fromNewFile(`${log}\n## Compact 恢复节\n> 粘贴以下内容`)).toBe(fallback)
  })

  test('an open fence or partial old heading across the append boundary cannot supply a heading', () => {
    for (const [before, added] of [
      ['~~~md\n', '#### 恢复提示\n示例\n~~~'],
      ['### 恢', '复提示\n示例'],
    ] as const) {
      expect(resumePrompt(before + added, path, null, { path, offset: before.length, text: added })).toBe(resumePrompt(null, path))
    }
  })

  test('a rewrite, an omitted preimage and a staged write cannot prove an append', () => {
    const write = { filePath: path, type: 'update', content: log }
    expect(appendFromWrite({ ...write, originalFile: '先前版本' })).toBe(null)
    expect(appendFromWrite({ ...write, originalFile: null })).toBe(null)
    expect(appendFromWrite({ ...write, originalFile: '', staged: true })).toBe(null)
  })

  test('Edit can leave the final newline outside its replacement', () => {
    const before = '上一轮\r\n'
    const added = '#### 恢复提示\r\n本轮\r\n'
    const receipt = appendFromWrite({
      filePath: path, originalFile: before, oldString: '上一轮', newString: '上一轮\r\n#### 恢复提示\r\n本轮',
    })
    expect(receipt).toEqual({ path, offset: before.length, text: added })
    expect(resumePrompt(before + added, path, null, receipt)).toContain('本轮')
  })

  test('the band link escapes spaces and brackets', () => {
    expect(fileLink('/x/2026 日志 (a).md')).toBe('[2026 日志 (a).md](file:///x/2026%20%E6%97%A5%E5%BF%97%20%28a%29.md)')
  })

  test('links Windows drive and UNC paths', () => {
    expect(fileLink('E:\\p q\\a.md')).toBe('[a.md](file:///E:/p%20q/a.md)')
    expect(fileLink('\\\\host\\share\\a.md')).toBe('[a.md](file://host/share/a.md)')
  })
})

describe('reading', () => {
  test('measures against a smaller compaction window', () => {
    const r = readingOf({ tokens: 359863, window: 1000000, percent: 36, breakdown: { rawMaxTokens: 400000 } })
    expect(r).toEqual({ percent: 90, tokens: 359863, window: 400000, isCompactWindow: true })
  })
  test('falls back to the model window without a breakdown or a smaller window', () => {
    expect(readingOf({ tokens: 300, window: 1000, percent: 30 }).percent).toBe(30)
    expect(readingOf({ tokens: 300, window: 1000, percent: 30, breakdown: { rawMaxTokens: 1000 } }).isCompactWindow).toBe(false)
  })
  test('no tokens yet is no reading', () => {
    expect(readingOf({ window: 1000, breakdown: { rawMaxTokens: 400 } }).percent).toBe(undefined)
  })
})
