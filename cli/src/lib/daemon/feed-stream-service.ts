
import { BaseDaemonService, type DaemonContext } from './service.js';
import type { DaemonServiceId } from '../daemon-services.js';
import { FeedHubServer } from '../feed/hub-server.js';
import { sharedFleetFeedHub, sharedLocalFeedHub } from '../feed/watch.js';
import { WarmReads, warmReadMethods, WARM_READ_REFRESH_MS } from './warm-reads.js';

export class FeedStreamService extends BaseDaemonService {
  readonly id: DaemonServiceId = 'feed-stream';

  private server: FeedHubServer | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | undefined;

  protected async onStart(ctx: DaemonContext): Promise<void> {
    const reads = new WarmReads();
    this.server = new FeedHubServer(sharedFleetFeedHub(), undefined, sharedLocalFeedHub(), {}, warmReadMethods(reads));
    await this.server.start();
    this.refreshTimer = setInterval(() => reads.tick((key, error) => {
      ctx.log('WARN', `warm read ${key} failed to refresh: ${error.message}`, { event: 'daemon.warm-read.failed', key, error: error.message });
    }), WARM_READ_REFRESH_MS);
    this.refreshTimer.unref();
    ctx.log('INFO', 'Feed stream hub listening (fan-out starts on first reader; ps.list, feed.list and fleet.list stay warm while read)');
  }

  protected async onStop(): Promise<void> {
    clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
    const server = this.server;
    this.server = null;
    if (server) await server.stop();
  }
}
