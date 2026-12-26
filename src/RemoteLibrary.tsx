import { lazy, Suspense, useEffect, useState } from "react";
import { ArrowLeft, Search, SlidersHorizontal } from "lucide-react";
import { Busy, ConnectorLogo, Empty, Modal } from "./components";
import GlobalSearch from "./GlobalSearch";
import type { Connection, Library, MediaItem, PlaybackSettings, Starred } from "./types";
import { isIptv } from "./iptv-library";
const LibraryBrowser = lazy(() => import("./LibraryBrowser"));
const YouTube = lazy(() => import("./YouTube"));
const RemoteEpisodes = lazy(() => import("./RemoteEpisodes"));
const ChannelGuide = lazy(() => import("./ChannelGuide"));
export default function RemoteLibrary({
  connections,
  library,
  hideYouTubeShorts = false,
  remoteOnly = false,
  cacheIdentity,
  onOpen,
  onFavorite,
  onStar,
  onControls,
  onClearQueue,
  onRemoveQueue,
}: {
  connections: Connection[];
  library: Library;
  hideYouTubeShorts?: boolean;
  remoteOnly?: boolean;
  cacheIdentity?: string;
  onOpen: (item: MediaItem, settings?: PlaybackSettings) => void;
  onFavorite: (item: MediaItem) => void;
  onStar: (value: Starred) => void;
  onControls?: () => void;
  onClearQueue: () => void;
  onRemoveQueue: (item: MediaItem) => void;
}) {
  const [source, setSource] = useState<Connection | null>(
      () => connections[0] || null,
    ),
    [parent, setParent] = useState<MediaItem | undefined>(),
    [channel, setChannel] = useState<
      { id: string; title: string } | undefined
    >(),
    [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [guideOf, setGuideOf] = useState<MediaItem | null>(null);
  const firstIptv = connections.find(isIptv);
  const sources = connections.filter(
    (c) => !isIptv(c) || c.id === firstIptv?.id,
  );
  useEffect(() => {
    if (!source && connections.length) setSource(connections[0]);
  }, [source, connections]);
  const open = (item: MediaItem, settings?: PlaybackSettings) => {
    if (item.type === "folder" || item.type === "series") {
      setSource(connections.find((c) => c.id === item.connectionId) || null);
      setParent(item);
      setQuery("");
      setSearch("");
    } else onOpen(item, settings);
  };
  return (
    <section className="remote-library" aria-label="Screen library">
      <div className="remote-library-heading">
        <div>
          <span className="eyebrow">PLAY ON YOUR SCREEN</span>
          <h1>Find your next watch.</h1>
        </div>
        {onControls && (
          <button className="button ghost small" onClick={onControls}>
            <SlidersHorizontal size={18} />
            Controls
          </button>
        )}
      </div>
      <form
        className="inline-search"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(search.trim());
        }}
      >
        <Search size={18} />
        <input
          aria-label="Search screen library"
          placeholder="Search all your content"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            if (!e.target.value) setQuery("");
          }}
        />
        <button className="button ghost small">Search</button>
      </form>
      <nav
        className="remote-source-buttons"
        aria-label="Screen content sources"
      >
        {sources.map((c) => (
          <button
            aria-pressed={
              source?.id === c.id || (isIptv(c) && !!source && isIptv(source))
            }
            key={c.id}
            onClick={() => {
              setSource(c);
              setParent(undefined);
              setChannel(undefined);
              setSearch("");
              setQuery("");
            }}
          >
            <ConnectorLogo type={c.type} />
            <span>
              {isIptv(c) ? "IPTV" : c.type === "youtube" ? "YouTube" : c.name}
            </span>
          </button>
        ))}
      </nav>
      <Suspense fallback={<Busy label="Loading your library…" />}>
        {query ? (
          <GlobalSearch
            query={query}
            connections={connections}
            library={library}
            hideYouTubeShorts={hideYouTubeShorts}
            onOpen={open}
            onFavorite={onFavorite}
            onChannel={(c, value) => {
              setSource(c);
              setChannel(value);
              setQuery("");
              setSearch("");
            }}
          />
        ) : source?.type === "youtube" ? (
          <YouTube
            key={`${source.id}:${channel?.id || ""}`}
            connections={connections}
            initialConnectionId={source.id}
            initialChannel={channel}
            library={library}
            remoteOnly={remoteOnly}
            cacheIdentity={cacheIdentity}
            hideYouTubeShorts={hideYouTubeShorts}
            onOpen={open}
            onFavorite={onFavorite}
            onStar={onStar}
            onConnect={() => {}}
            onClearQueue={onClearQueue}
            onRemoveQueue={onRemoveQueue}
          />
        ) : source &&
          parent &&
          (parent.type === "series" ||
            (parent.type === "folder" && !!parent.seriesId)) ? (
          <section>
            <div className="remote-series-heading">
              <button
                type="button"
                className="icon-button"
                aria-label="Back to library"
                onClick={() => setParent(undefined)}
              >
                <ArrowLeft size={20} />
              </button>
              <h2>{parent.title}</h2>
            </div>
            <RemoteEpisodes
              key={`${source.id}:${parent.id}`}
              item={parent}
              onSelect={onOpen}
            />
          </section>
        ) : source ? (
          <LibraryBrowser
            key={`${source.id}:${parent?.id || ""}`}
            mode="catalog"
            selectedConnection={source}
            initialParent={parent}
            connections={connections}
            library={library}
            hideYouTubeShorts={hideYouTubeShorts}
            query=""
            onOpen={open}
            onBrowseSeries={(item) => setParent(item)}
            onFavorite={onFavorite}
            onStar={onStar}
            onConnect={() => {}}
            onYouTube={() =>
              setSource(connections.find((c) => c.type === "youtube") || null)
            }
            onGuide={setGuideOf}
          />
        ) : (
          <Empty title="Select a source">
            Choose a library above. Titles play on the paired screen.
          </Empty>
        )}
      </Suspense>
      {guideOf && (
        <Suspense
          fallback={
            <Modal title={guideOf.title} onClose={() => setGuideOf(null)}>
              <Busy label="Loading programs" />
            </Modal>
          }
        >
          <ChannelGuide
            channel={guideOf}
            onClose={() => setGuideOf(null)}
            onOpen={(item, settings) => {
              setGuideOf(null);
              open(item, settings);
            }}
          />
        </Suspense>
      )}
    </section>
  );
}
