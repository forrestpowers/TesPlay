// A small stand-in for YouTube: answers in the shapes youtube.com and its TV app send, for a
// handful of made-up channels. Tests change `world` to put a channel on air or to break it.
const text = value => ({ runs: [{ text: value }] });
const picture = id => `https://yt3.googleusercontent.com/${id}=s900-c-k-c0x00ffffff-no-rj`;
export const channelId = name => `UC${name}${'_'.repeat(22 - name.length)}`;
export const videoId = name => `${name}${'-'.repeat(11 - name.length)}`;

/** A video on a channel page of the web app. */
export const lockup = ({ id, title, badge = '12:34', live = false, about = [] }) => ({ richItemRenderer: { content: { lockupViewModel: {
  contentId: id, contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
  contentImage: { thumbnailViewModel: { image: { sources: [{ url: `https://i.ytimg.com/vi/${id}/hq720.jpg`, width: 720 }] }, overlays: [{ thumbnailBottomOverlayViewModel: { badges: [{ thumbnailBadgeViewModel: { text: badge, badgeStyle: `THUMBNAIL_OVERLAY_BADGE_STYLE_${live ? 'LIVE' : 'DEFAULT'}` } }] } }] } },
  metadata: { lockupMetadataViewModel: { title: { content: title }, metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: about.map(content => ({ text: { content } })) }] } } } },
} } } });
const goOn = token => ({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } });
export const channelPage = (channel, tab, items, token) => ({
  metadata: { channelMetadataRenderer: { title: channel.title, externalId: channel.id, avatar: { thumbnails: [{ url: picture(channel.picture || channel.id), width: 900 }] } } },
  contents: { twoColumnBrowseResultsRenderer: { tabs: [
    { tabRenderer: { title: 'Home', selected: !tab, endpoint: { commandMetadata: { webCommandMetadata: { url: `/@${channel.id}/featured` } } }, content: {} } },
    ...(tab ? [{ tabRenderer: { title: tab, selected: true, endpoint: { commandMetadata: { webCommandMetadata: { url: `/@${channel.id}/${tab}` } } }, content: { richGridRenderer: { contents: [...items, ...(token ? [goOn(token)] : [])] } } } }] : []),
  ] } },
  // Menus and panels of the page carry tokens too; they are not the list's.
  engagementPanels: [goOn('panel-token')],
});
/** A tile of the TV app. */
export const tile = ({ id, title, lines = [], badge = '10:00', live = false, channel, type = 'VIDEO', thumb }) => ({ tileRenderer: {
  contentId: id, contentType: `TILE_CONTENT_TYPE_${type}`,
  header: { tileHeaderRenderer: { thumbnail: { thumbnails: [{ url: thumb || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, width: 480 }] }, thumbnailOverlays: badge ? [{ thumbnailOverlayTimeStatusRenderer: { text: text(badge), style: live ? 'LIVE' : 'DEFAULT' } }] : [] } },
  metadata: { tileMetadataRenderer: { title: { simpleText: title }, lines: lines.map(line => ({ lineRenderer: { items: [{ lineItemRenderer: { text: text(line) } }] } })) } },
  ...(channel ? { onLongPressCommand: { showMenuCommand: { menu: { menuRenderer: { items: [{ menuNavigationItemRenderer: { text: text('Go to channel'), navigationEndpoint: { browseEndpoint: { browseId: channel } } } }] } } } } } : {}),
} });
const popularVideo = ({ id, title, author, channel, watching, ended }) => ({ richItemRenderer: { content: { videoRenderer: {
  videoId: id, title: text(title), thumbnail: { thumbnails: [{ url: `https://i.ytimg.com/vi/${id}/hq720.jpg`, width: 720 }] },
  ownerText: { runs: [{ text: author, navigationEndpoint: { browseEndpoint: { browseId: channel } } }] },
  ...(ended ? { publishedTimeText: { simpleText: 'Streamed 3 seconds ago' }, lengthText: { simpleText: '25:15' } } : { shortViewCountText: { runs: [{ text: watching }, { text: ' watching' }] } }),
  thumbnailOverlays: [{ thumbnailOverlayTimeStatusRenderer: { text: text(ended ? '25:15' : 'LIVE'), style: ended ? 'DEFAULT' : 'LIVE' } }],
} } } });

/**
 * `world.channels[id]`: { title, videos: [{ id, title, ago, badge }], live: [{ id, title, watching }],
 * scheduled, streamed, picture, fail, hang }. `world.feeds[browseId]`: pages of TV tiles.
 * `world.popular`: broadcasts on youtube.com/live. `world.down` refuses everything.
 */
export function fakeYouTube(world = {}) {
  world.channels ??= {}; world.feeds ??= {}; world.popular ??= []; world.pageSize ??= 30;
  const requests = [];
  const refuse = () => { throw new Error('Request to YouTube failed with status code 503'); };
  async function answer(endpoint, args) {
    if (world.delay) await new Promise(resolve => setTimeout(resolve, world.delay));
    if (world.down) refuse();
    if (endpoint === '/navigation/resolve_url') {
      const id = /channel\/([^/]+)\/live$/.exec(args.url)?.[1], channel = world.channels[id];
      if (channel?.hang) await new Promise(() => {});
      if (!channel || channel.fail) refuse();
      const next = channel.live?.[0] || channel.scheduled?.[0];
      return { endpoint: next ? { watchEndpoint: { videoId: next.id } } : { browseEndpoint: { browseId: id } } };
    }
    const feed = world.feeds[args.browseId];
    if (feed) {
      if (world.feedsFail) refuse();
      return { items: feed[0] || [], ...(feed.length > 1 ? { continuations: [{ nextContinuationData: { continuation: `feed:${args.browseId}:1` } }] } : {}) };
    }
    const more = /^feed:([^:]+):(\d+)$/.exec(args.continuation || '');
    if (more) { const all = world.feeds[more[1]], at = Number(more[2]); return { items: all[at], ...(all.length > at + 1 ? { continuations: [{ nextContinuationData: { continuation: `feed:${more[1]}:${at + 1}` } }] } : {}) }; }
    if (args.browseId === 'UC4R8DWoMoI7CAwX8_LjQHig') return channelPage({ id: args.browseId, title: 'Live' }, 'livetab', world.popular.map(popularVideo));
    const further = /^videos:([^:]+):(\d+)$/.exec(args.continuation || '');
    const channel = { id: args.browseId || further?.[1], ...world.channels[args.browseId || further?.[1]] };
    if (channel.hang) await new Promise(() => {});
    if (!channel.title || channel.fail) refuse();
    const videos = (channel.videos || []).map(v => lockup({ ...v, about: v.about || ['1K views', ...(v.ago ? [v.ago] : [])] }));
    if (further) {
      const at = Number(further[2]), end = at + world.pageSize;
      return { onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [...videos.slice(at, end), ...(videos.length > end ? [goOn(`videos:${channel.id}:${end}`)] : [])] } }] };
    }
    if (/^EgdzdHJlYW1z/.test(args.params)) {
      const streams = [
        ...(channel.scheduled || []).map(v => lockup({ ...v, badge: 'Upcoming', about: ['4 waiting', 'Scheduled for 12/28/26, 11:00 AM'] })),
        ...(channel.live || []).map(v => lockup({ ...v, badge: 'LIVE', live: true, about: v.watching ? [`${v.watching} watching`] : [] })),
        ...(channel.streamed || []).map(v => lockup({ ...v, badge: '1:21:21', about: ['188K views', 'Streamed 2 days ago'] })),
      ];
      return channelPage(channel, streams.length ? 'streams' : '', streams);
    }
    return channelPage(channel, videos.length ? 'videos' : '', videos.slice(0, world.pageSize), videos.length > world.pageSize ? `videos:${channel.id}:${world.pageSize}` : null);
  }
  const createInnertube = async options => {
    const session = { on() {}, signIn: async tokens => { session.oauth.oauth2_tokens = tokens; }, oauth: { oauth2_tokens: null, setTokens(tokens) { this.oauth2_tokens = tokens; } }, player: {}, context: { client: {} } };
    return {
      options, session,
      actions: { execute: async (endpoint, args) => { requests.push({ endpoint, args, client: options.client_type || 'WEB', player: options.retrieve_player !== false }); return { data: await answer(endpoint, args) }; } },
      search: async (q, filters) => { if (world.down) refuse(); return { videos: filters?.type ? (world.search || []) : [], channels: Object.entries(world.channels).filter(([, ch]) => ch.title.toLowerCase().includes(String(q).toLowerCase())).map(([id, ch]) => ({ type: 'Channel', author: { id, name: ch.title, thumbnails: [{ url: picture(ch.picture || id), width: 176 }] } })), has_continuation: false }; },
      getBasicInfo: async () => { throw new Error('no playback in this fixture'); },
    };
  };
  return { world, requests, createInnertube, asked: match => requests.filter(r => JSON.stringify(r.args).includes(match)) };
}
