import { AdapterError } from '../errors.ts'
import type { AdapterResult, AdapterRunContext, DshAdapter, MockAdapterConfig } from '../types.ts'
import { sleep } from '../util.ts'

/**
 * Deterministic adapter used by the test suite and for local integration work.
 * Prompt directives: [FAIL], [SLOW], [EMPTY].
 */
export class MockAdapter implements DshAdapter {
  readonly kind = 'mock'
  readonly version = 'mock-1'
  readonly supportsCancel = true
  readonly supportsResume = true

  private readonly config: MockAdapterConfig

  constructor(config: MockAdapterConfig) {
    this.config = config
  }

  async run(context: AdapterRunContext): Promise<AdapterResult> {
    const step = this.config.stepDelayMs
    context.emit('turn.started', {
      adapter: 'mock',
      cwd: context.cwd,
      provider: context.provider,
      model: context.model,
      resume: context.resumeSession,
    })
    await this.wait(step, context)
    context.emit('assistant.message', { text: 'working' })
    await this.wait(step, context)

    if (context.prompt.includes('[FAIL]')) {
      throw new AdapterError('mock_failure', 'mock adapter failure requested by prompt', { retryable: true })
    }
    if (context.prompt.includes('[SLOW]')) {
      await sleep(60_000, context.signal)
      throw new AdapterError('cancelled', 'cancelled')
    }
    if (context.prompt.includes('[EMPTY]')) {
      context.emit('turn.ended', { reason: 'completed' })
      return { finishReason: 'completed', resultSummary: null, warnings: ['empty result requested'] }
    }

    const text = context.prompt
      .replaceAll('[FAIL]', '')
      .replaceAll('[SLOW]', '')
      .replaceAll('[EMPTY]', '')
      .trim()
    context.emit('turn.ended', { reason: 'completed' })
    return {
      finishReason: 'completed',
      resultSummary: `Mock result for: ${text.slice(0, 500)}`,
      warnings: [],
    }
  }

  private async wait(ms: number, context: AdapterRunContext): Promise<void> {
    try {
      await sleep(ms, context.signal)
    } catch {
      throw new AdapterError('cancelled', 'cancelled')
    }
  }
}
