import fs from 'fs/promises'
import assert from 'assert'
import { TgzArchive } from './tgz.ts'

const test: {
  (name: string, fn?: Function): void
  skip: (name: string, ...args: any) => void
  mode: (mode: 'stop' | 'continue') => void
  run: () => Promise<void>
} = ((global: any) => {
  let tests: {name: string, fn?: Function}[] = [], _mode: 'stop' | 'skip' | 'continue' = 'continue', _skip: boolean, _run: boolean
  const test = (name: string, fn?: Function) => {
    tests.push({ name, fn })
    !_run && tests.length === 1 && process.nextTick(test.run)
  }
  test.skip = (name: string, ...args: any) => name ? test(name) : _skip = true
  test.mode = (mode: 'stop' | 'skip' | 'continue') => _mode = mode
  test.run = async () => {
    if (_run) return
    _run = true
    const {log, error, warn} = console
    let count = 0, fail = 0, lastError: Error | undefined 
    const run = async (prefix: string) => {
      for (const {name, fn} of tests) {
        const stime = performance.now(), out = (pre: string, msg?: string, post?: string) => log(`${prefix}\x1b[${pre} ${name}${msg?': '+msg:''}\x1b[90m (${post||(performance.now() - stime).toFixed(1)+'ms'})\x1b[0m`)
        try {
          count++
          tests = []
          if (!(_skip = !fn))
            await fn()
          if (_skip) {
            out('90m—', '', 'skipped')
            count--
          } else if (tests.length) {
            out('32m—')
            await run(prefix + '  ')
            if (_mode === 'stop' && lastError)
              return
            lastError = undefined
          } else
            out('32m✔')
        } catch (e: any) {
          fail++
          out('31m✘', e.message)
          e.name !== 'AssertionError' && error(e.stack);
          lastError = e
          if (_mode !== 'continue')
            return
        }
      }
    }
    tests.length && await run('');
    _run = false
    if (count) {
      const ignRes = ['CloseReq', 'PipeWrap', 'TTYWrap', 'FSReqCallback']
      const l = '—'.repeat(16)+'\n', res = process.getActiveResourcesInfo().filter(n => !ignRes.includes(n))
      log(`\x1b[${fail?'33m'+l+'✘':'32m'+l+'✔'} ${count-fail}/${count} ${fail?'FAILED':'SUCCESS'}\x1b[0m`)
      res.length && warn('Active resources:', ...res)
      res.length && setTimeout(() => process.exit(1), 1000)
    }
  }
  return global.test = test
})(global)

test('tgz', async () => {
  test('init', async () => {
    await fs.rm('tmp/tgz', { recursive: true, force: true })
    await fs.mkdir('tmp/tgz', { recursive: true })
    await fs.mkdir('tmp/tgz/1', { recursive: true })
    await fs.mkdir('tmp/tgz/2', { recursive: true })
    await fs.mkdir('tmp/tgz/3', { recursive: true })
    await fs.writeFile('tmp/tgz/1/1-1.txt', '1-1')
    await fs.writeFile('tmp/tgz/1/1-2.txt', '1-2')
    await fs.writeFile('tmp/tgz/tgz.txt', 'tgz')
  })

  test('create', async () => {
    const archive = new TgzArchive('tmp/test.tar.gz')
    await archive.add('tmp/tgz', '.')
    await archive.addContent('2/2-1.txt', '2-1')
    await archive.finish()
  })

  test('list', async () => {
    const list = await TgzArchive.list('tmp/test.tar.gz')
    assert.deepEqual(list, ['1/', '1/1-1.txt', '1/1-2.txt', '2/', '3/', 'tgz.txt', '2/2-1.txt'])
  })

  test('extract', async () => {
    await fs.mkdir('tmp/tgz/extract', { recursive: true })
    await TgzArchive.extract('tmp/test.tar.gz', 'tmp/tgz/extract')

    assert.equal(await fs.readFile('tmp/tgz/extract/1/1-1.txt', 'utf-8'), '1-1')
    assert.equal(await fs.readFile('tmp/tgz/extract/1/1-2.txt', 'utf-8'), '1-2')
    assert.equal(await fs.readFile('tmp/tgz/extract/2/2-1.txt', 'utf-8'), '2-1')
    assert.equal(await fs.readFile('tmp/tgz/extract/tgz.txt', 'utf-8'), 'tgz')
  })

  test('extract-2-1', async () => {
    const buffer = await TgzArchive.extractFile('tmp/test.tar.gz', '2/2-1.txt')
    assert.equal(buffer.toString(), '2-1')
  })

  test('cleanup', async () => {
    await fs.rm('tmp', { recursive: true, force: true })
  })
})
