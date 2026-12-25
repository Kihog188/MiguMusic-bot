// index.js
require('dotenv').config();
const {
  Client,
  GatewayIntentBits,
  EmbedBuilder,
  MessageFlags,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
} = require('discord.js');
const { Shoukaku, Connectors, LoadType } = require('shoukaku');
const ytdlp = require('youtube-dl-exec');
const ytSearch = require('yt-search');
const fs = require('fs');
const path = require('path');

// Các bộ lọc âm thanh của Lavalink. key = giá trị chọn trong lệnh /filter.
// Lavalink áp filter trực tiếp lên bài đang phát, không cần phát lại từ đầu.
const FILTERS = {
  off: {},
  bassboost: { equalizer: [0, 1, 2, 3].map((band) => ({ band, gain: 0.3 })) },
  nightcore: { timescale: { rate: 1.25 } },
  '8d': { rotation: { rotationHz: 0.09 } },
  treble: { equalizer: [10, 11, 12, 13, 14].map((band) => ({ band, gain: 0.25 })) },
  vaporwave: { timescale: { rate: 0.8 } },
};

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
  ],
});

// Lavalink chạy cạnh bot (xem lavalink/application.yml). Mặc định nghe ở 127.0.0.1:2333.
const LAVALINK_NODE = {
  name: 'main',
  url: process.env.LAVALINK_URL || '127.0.0.1:2333',
  auth: process.env.LAVALINK_PASSWORD || 'youshallnotpass',
};
const shoukaku = new Shoukaku(
  new Connectors.DiscordJS(client),
  [LAVALINK_NODE],
  // Lavalink khởi động lại (JVM) mất vài chục giây -> thử kết nối lại mãi, đừng bỏ cuộc
  { reconnectTries: Infinity, reconnectInterval: 5 },
);

// Lỗi của shoukaku 4.3.0: thử lại thất bại vài lần rồi mới kết nối được thì nó vẫn coi là hỏng,
// tự đóng kết nối và xoá node khỏi danh sách -> bot kẹt "Can't find any nodes" tới khi khởi động lại.
// Kiểm tra định kỳ, node bị xoá thì thêm lại.
setInterval(() => {
  // trước khi client sẵn sàng thì shoukaku chưa tự thêm node, đừng chen vào
  if (!client.isReady() || shoukaku.nodes.has(LAVALINK_NODE.name)) return;
  console.warn(`Node Lavalink "${LAVALINK_NODE.name}" bị gỡ, thêm lại...`);
  shoukaku.addNode(LAVALINK_NODE);
}, 15_000).unref();

shoukaku.on('ready', (name, lavalinkResume) => {
  console.log(`Lavalink "${name}" đã sẵn sàng.`);
  // Lavalink vừa khởi động lại -> mọi player cũ trên node này đã mất, dọn hàng đợi
  if (lavalinkResume) return;
  for (const [guildId, queue] of queues) {
    if (queue.player.node.name === name) void destroyQueue(guildId);
  }
});
shoukaku.on('error', (name, err) => console.error(`Lỗi Lavalink "${name}":`, err?.message || err));
shoukaku.on('close', (name, code, reason) => console.warn(`Mất kết nối Lavalink "${name}" (${code}) ${reason || ''}`));

// Lưu trữ hàng đợi (queue) cho mỗi server (guild), key = guildId
// queue = { player, songs: [{title, url, encoded?, query?, length?, isStream?, artwork?}],
//           textChannelId, playing, filter, loop, npMessage }
// - encoded: track Lavalink đã có sẵn (YouTube/SoundCloud tìm qua Lavalink)
// - query: bài Spotify, từ khoá để tìm bản tương ứng trên YouTube lúc phát
// - length: độ dài (ms) nếu đã biết; isStream: livestream; artwork: link ảnh bìa
// - loop: 'off' | 'track' (lặp 1 bài) | 'queue' (lặp cả hàng đợi)
// - npMessage: tin "Migu đang hát" có nút điều khiển của bài hiện tại
const queues = new Map();

// 225000 -> "3:45", 3725000 -> "1:02:05"
function formatDuration(ms) {
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

// Nhãn độ dài để hiện cạnh tên bài, rỗng nếu chưa biết
function durationLabel(song) {
  if (song.isStream) return '🔴 Live';
  return song.length > 0 ? formatDuration(song.length) : '';
}

function isYoutubeUrl(text) {
  return /^https?:\/\/(www\.|music\.|m\.)?(youtube\.com|youtu\.be)\//i.test((text || '').trim());
}

function isUrl(text) {
  return /^https?:\/\//i.test((text || '').trim());
}

// Trên máy chủ cloud, YouTube chặn Lavalink (IP datacenter) nhưng yt-dlp có cookies vẫn qua.
// Đặt YT_VIA_YTDLP=1 để bỏ qua bước thử Lavalink với YouTube, đi thẳng yt-dlp cho nhanh.
const FORCE_YTDLP = process.env.YT_VIA_YTDLP === '1';

// Tuỳ chọn chung cho mọi lần gọi yt-dlp.
// - jsRuntimes: dùng Node có sẵn để giải n-challenge của YouTube (không có sẽ bị 403 khi tải)
// - cookies: đặt YTDL_COOKIES=đường/dẫn/cookies.txt trong .env khi host bị YouTube chặn IP
//   (VPS/cloud). Chạy ở máy cá nhân thì không cần.
const YTDLP_BASE = {
  noWarnings: true,
  jsRuntimes: 'node',
  ...(process.env.YTDL_COOKIES ? { cookies: process.env.YTDL_COOKIES } : {}),
};

function getNode() {
  const node = shoukaku.getIdealNode();
  if (!node) throw new Error('Lavalink chưa sẵn sàng');
  return node;
}

function trackToSong(track) {
  return {
    title: track.info.title,
    url: track.info.uri,
    encoded: track.encoded,
    length: track.info.length,
    isStream: track.info.isStream,
    artwork: track.info.artworkUrl,
  };
}

// Đổi kết quả loadtracks của Lavalink thành { songs, playlistTitle }, hoặc null nếu không có gì
function lavalinkToSongs(res) {
  switch (res?.loadType) {
    case LoadType.TRACK:
      return { songs: [trackToSong(res.data)], playlistTitle: null };
    case LoadType.SEARCH:
      return res.data.length ? { songs: [trackToSong(res.data[0])], playlistTitle: null } : null;
    case LoadType.PLAYLIST:
      return {
        songs: res.data.tracks.slice(0, 100).map(trackToSong), // giới hạn 100 bài
        playlistTitle: res.data.info.name || 'Playlist',
      };
    default:
      return null;
  }
}

// Link có chứa list= -> là playlist
function isPlaylistUrl(text) {
  return /[?&]list=/.test((text || '').trim());
}

// Đường dự phòng khi Lavalink không lấy được thông tin YouTube: yt-dlp (link) / yt-search (từ khoá).
// Bài lấy theo đường này không có `encoded`, lúc phát sẽ đi qua yt-dlp.
async function resolveTracksYtdlp(input) {
  if (!isYoutubeUrl(input)) {
    const result = await ytSearch(input);
    const video = result.videos[0];
    const song = video && { title: video.title, url: video.url, length: video.seconds * 1000 };
    return { songs: song ? [song] : [], playlistTitle: null };
  }

  if (isPlaylistUrl(input)) {
    try {
      const info = await ytdlp(input, {
        ...YTDLP_BASE,
        dumpSingleJson: true,
        flatPlaylist: true,
        skipDownload: true,
      });
      const entries = Array.isArray(info?.entries) ? info.entries : [];
      const songs = entries
        .filter((e) => e && e.id && e.title && !/^\[(Deleted|Private|Unavailable)/i.test(e.title))
        .slice(0, 100)
        .map((e) => ({
          title: e.title,
          url: e.url && /^https?:/.test(e.url)
            ? e.url
            : `https://www.youtube.com/watch?v=${e.id}`,
          length: e.duration ? e.duration * 1000 : undefined,
        }));
      if (songs.length > 0) {
        return { songs, playlistTitle: info.title || 'Playlist' };
      }
      // playlist rỗng -> rơi xuống xử lý như video đơn
    } catch (err) {
      console.error('Không lấy được playlist, thử phát như video đơn:', err?.message || err);
    }
  }

  const info = await ytdlp(input, {
    ...YTDLP_BASE,
    dumpSingleJson: true,
    noPlaylist: true,
    skipDownload: true,
  });
  const song = {
    title: info.title,
    url: info.webpage_url || input,
    length: info.duration ? info.duration * 1000 : undefined,
    isStream: Boolean(info.is_live),
    artwork: info.thumbnail,
  };
  return { songs: [song], playlistTitle: null };
}

const SPOTIFY_URL = /^https?:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist)\/([A-Za-z0-9]+)/i;

// Spotify không cho tải nhạc, chỉ lấy tên bài + nghệ sĩ từ trang nhúng công khai
// (không cần tài khoản developer), rồi lúc phát sẽ tìm bản tương ứng trên YouTube.
async function resolveSpotify(url) {
  const [, type, id] = url.match(SPOTIFY_URL);
  const res = await fetch(`https://open.spotify.com/embed/${type.toLowerCase()}/${id}`, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  if (!res.ok) throw new Error(`Spotify trả về ${res.status}`);
  const html = await res.text();
  const json = html.match(/<script id="__NEXT_DATA__" type="application\/json">(.+?)<\/script>/s)?.[1];
  const entity = json && JSON.parse(json).props?.pageProps?.state?.data?.entity;
  if (!entity) throw new Error('Không đọc được dữ liệu trang Spotify');

  const toSong = (name, artists, trackUrl, length) => ({
    title: artists ? `${artists} - ${name}` : name,
    url: trackUrl,
    query: `${artists} ${name} audio`.trim(),
    length,
    // Độ dài trên Spotify, để chọn bản YouTube khớp (length sẽ bị thay bằng độ dài bản thật khi phát)
    spotifyLength: length,
  });

  if (type.toLowerCase() === 'track') {
    const artists = (entity.artists || []).map((a) => a.name).join(', ');
    return { songs: [toSong(entity.name, artists, url, entity.duration)], playlistTitle: null };
  }

  const songs = (entity.trackList || [])
    .filter((t) => t.title && t.isPlayable !== false)
    .slice(0, 100) // giới hạn 100 bài
    .map((t) => toSong(t.title, t.subtitle, `https://open.spotify.com/track/${t.uri.split(':').pop()}`, t.duration));
  return { songs, playlistTitle: entity.name || 'Spotify' };
}

// Trả về { songs: [{title,url,encoded?,query?}], playlistTitle }. Luôn là mảng (1 hoặc nhiều bài).
async function resolveTracks(input) {
  const text = input.trim();
  if (SPOTIFY_URL.test(text)) return resolveSpotify(text);

  const identifier = isUrl(text) ? text : `ytsearch:${text}`;

  let res;
  try {
    res = await getNode().rest.resolve(identifier);
  } catch (err) {
    console.error('Lavalink không tìm được bài:', err?.message || err);
  }
  const found = lavalinkToSongs(res);
  if (found) return found;

  if (res?.loadType === LoadType.ERROR) {
    console.warn(`Lavalink báo lỗi với "${text}":`, res.data?.message);
  }
  // Link không phải YouTube (SoundCloud...) thì yt-dlp cũng không giúp gì
  if (isUrl(text) && !isYoutubeUrl(text)) return { songs: [], playlistTitle: null };
  return resolveTracksYtdlp(text);
}

// Thư mục chứa file audio yt-dlp tải về. Lavalink đọc file ở đây qua nguồn `local`,
// nên Lavalink phải chạy cùng máy và cùng user với bot.
const AUDIO_DIR = path.resolve(process.env.AUDIO_CACHE_DIR || path.join(__dirname, 'cache'));
fs.rmSync(AUDIO_DIR, { recursive: true, force: true }); // file sót lại từ lần chạy trước
fs.mkdirSync(AUDIO_DIR, { recursive: true });

function dropFile(song) {
  if (!song?.file) return;
  fs.rm(song.file, { force: true }, () => {});
  song.file = null;
}

// Thứ yt-dlp tải được cho bài này: link YouTube, hoặc với bài Spotify là bản YouTube đã chọn
// (matchUrl), chưa chọn được thì từ khoá tìm trên YouTube.
// null = bài từ nguồn khác (SoundCloud...), chỉ Lavalink phát được.
function ytdlpTarget(song) {
  if (isYoutubeUrl(song.url)) return song.url;
  if (song.matchUrl) return song.matchUrl;
  if (song.query) return `ytsearch1:${song.query}`;
  return null;
}

// Bài Spotify: trong vài kết quả YouTube đầu, chọn bản dài gần bản Spotify nhất.
// Kết quả đầu thường là MV, mà MV Việt hay có đoạn phim dẫn dài -> lệch cả vài phút.
const SPOTIFY_MATCH_CANDIDATES = 5;
const SPOTIFY_MATCH_TOLERANCE_MS = 15_000;

function pickClosestToSpotify(items, getLengthMs, spotifyLength) {
  if (!items.length) return null;
  if (!spotifyLength) return items[0];
  let best = null;
  let bestDiff = Infinity;
  for (const item of items.slice(0, SPOTIFY_MATCH_CANDIDATES)) {
    const diff = Math.abs((getLengthMs(item) || 0) - spotifyLength);
    if (diff < bestDiff) {
      best = item;
      bestDiff = diff;
    }
  }
  // Không bản nào khớp độ dài -> giữ kết quả đầu như cũ
  return bestDiff <= SPOTIFY_MATCH_TOLERANCE_MS ? best : items[0];
}

// Tìm bằng yt-search (không qua yt-dlp nên không tốn lượt dùng cookies), lưu bản đã chọn vào
// song.matchUrl để lặp bài / thử lại không phải tìm lại. Lỗi thì để yt-dlp tự tìm như cũ.
async function findSpotifyMatch(song) {
  if (song.matchUrl || !song.query || isYoutubeUrl(song.url)) return;
  try {
    const { videos } = await ytSearch(song.query);
    const best = pickClosestToSpotify(videos || [], (v) => v.seconds * 1000, song.spotifyLength);
    if (best) song.matchUrl = best.url;
  } catch (err) {
    console.warn(`Không tìm được bản YouTube khớp cho "${song.title}":`, err?.message || err);
  }
}

// yt-dlp (có cookies) tự tải audio YouTube về ổ đĩa, rồi Lavalink phát file đó.
// Không đưa link googlevideo cho Lavalink được: YouTube trả 403 vì Lavalink không gửi
// kèm header/token như yt-dlp.
async function encodeViaYtdlp(node, song) {
  // Lặp 1 bài thì file của lần trước vẫn còn -> phát lại luôn, khỏi tải lại
  if (!song.file || !fs.existsSync(song.file)) {
    await findSpotifyMatch(song);
    const out = await ytdlp(ytdlpTarget(song), {
      ...YTDLP_BASE,
      // YouTube đôi khi chỉ trả mỗi format 18 (mp4 có hình, SABR) -> lấy luôn bản đó thay vì báo lỗi
      format: 'bestaudio[ext=webm]/bestaudio/best[acodec!=none]',
      output: path.join(AUDIO_DIR, `${Date.now()}-%(id)s.%(ext)s`),
      print: 'after_move:filepath',
      noSimulate: true,
      noPlaylist: true,
      noProgress: true,
    });
    const file = String(out).trim().split('\n').pop();
    if (!file || !fs.existsSync(file)) throw new Error('yt-dlp không tải được file audio');
    song.file = file;
  }

  const res = await node.rest.resolve(song.file);
  if (res?.loadType !== LoadType.TRACK) {
    dropFile(song);
    throw new Error(`Lavalink không mở được file từ yt-dlp (${res?.loadType}: ${res?.data?.message || ''})`);
  }
  // File local không có ảnh bìa -> lấy ảnh của video YouTube từ id trong tên file
  const videoId = path.basename(song.file).match(/^\d+-(.+)\.[^.]+$/)?.[1];
  if (!song.artwork && videoId) song.artwork = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  return res.data;
}

// Chọn đường phát cho một bài, trả về track Lavalink ({ encoded, info }).
// Bài đã có `encoded` sẵn thì `info` bỏ trống vì thông tin đã lưu trong song.
async function encodeSong(node, song) {
  const target = ytdlpTarget(song);
  if (target && (song.viaYtdlp || FORCE_YTDLP || (!song.encoded && !song.query))) {
    return encodeViaYtdlp(node, song);
  }
  if (song.encoded) return { encoded: song.encoded };

  // Bài Spotify: để Lavalink tìm bản tương ứng trên YouTube, không được thì nhờ yt-dlp
  const res = await node.rest.resolve(`ytsearch:${song.query}`);
  if (res?.loadType === LoadType.SEARCH && res.data.length) {
    return pickClosestToSpotify(res.data, (t) => t.info.length, song.spotifyLength);
  }
  return encodeViaYtdlp(node, song);
}

function getQueue(guildId) {
  return queues.get(guildId);
}

// Tự rời kênh: hết bài quá IDLE_LEAVE_MINUTES phút, hoặc kênh không còn ai quá EMPTY_LEAVE_MINUTES phút
const IDLE_LEAVE_MS = Number(process.env.IDLE_LEAVE_MINUTES || 3) * 60_000;
const EMPTY_LEAVE_MS = Number(process.env.EMPTY_LEAVE_MINUTES || 3) * 60_000;

function clearTimer(queue, name) {
  if (!queue?.[name]) return;
  clearTimeout(queue[name]);
  queue[name] = null;
}

function scheduleLeave(guildId, queue, name, ms, message) {
  if (queue[name]) return;
  queue[name] = setTimeout(async () => {
    queue[name] = null;
    if (queues.get(guildId) !== queue) return;
    await sendToQueueChannel(queue, message);
    await destroyQueue(guildId);
  }, ms);
}

// Kênh của bot không còn người (bot khác không tính) -> tạm dừng và hẹn giờ rời.
// Có người quay lại trước khi hết giờ -> huỷ hẹn và phát tiếp.
function checkEmptyChannel(guild) {
  const queue = queues.get(guild.id);
  const channel = guild.members.me?.voice?.channel;
  if (!queue || !channel) return;

  const humans = channel.members.filter((m) => !m.user.bot).size;
  if (humans === 0) {
    if (queue.emptyTimer) return;
    if (queue.playing && !queue.player.paused) {
      queue.pausedForEmpty = true;
      void queue.player.setPaused(true).then(() => refreshNowPlaying(queue)).catch(() => {});
    }
    scheduleLeave(guild.id, queue, 'emptyTimer', EMPTY_LEAVE_MS, '🥺 Không còn ai, Migu về nha~');
  } else if (queue.emptyTimer) {
    clearTimer(queue, 'emptyTimer');
    if (queue.pausedForEmpty) {
      queue.pausedForEmpty = false;
      void queue.player.setPaused(false).then(() => refreshNowPlaying(queue)).catch(() => {});
    }
  }
}

async function destroyQueue(guildId) {
  const queue = queues.get(guildId);
  clearTimer(queue, 'idleTimer');
  clearTimer(queue, 'emptyTimer');
  if (queue) retireNowPlaying(queue);
  dropFile(queue?.songs[0]);
  queues.delete(guildId);
  try {
    await shoukaku.leaveVoiceChannel(guildId);
  } catch (err) {
    // kết nối có thể đã bị huỷ từ trước — bỏ qua
  }
}

// Gửi tin vào kênh chat nơi gọi /play. Trả về tin đã gửi, hoặc null nếu không gửi được.
async function sendToChannel(queue, payload) {
  try {
    let textChannel = client.channels.cache.get(queue.textChannelId);
    if (!textChannel) {
      textChannel = await client.channels.fetch(queue.textChannelId);
    }
    if (textChannel && typeof textChannel.send === 'function') {
      return await textChannel.send(payload);
    }
    console.warn('textChannel not sendable', queue.textChannelId);
  } catch (err) {
    console.error('Không thể gửi thông báo vào channel:', err);
  }
  return null;
}

function sendToQueueChannel(queue, content) {
  return sendToChannel(queue, {
    embeds: [new EmbedBuilder().setColor(0x1DB954).setDescription(content)],
  });
}

// Lặp: tắt -> lặp 1 bài -> lặp cả hàng đợi -> tắt
const LOOP_NEXT = { off: 'track', track: 'queue', queue: 'off' };

// Biểu tượng nút: tên emoji riêng của bot (Developer Portal -> Emojis) -> emoji dự phòng.
// Chưa tải ảnh nào lên thì nút vẫn dùng emoji thường.
const BUTTON_EMOJIS = {
  migu_pause: '⏸️',
  migu_play: '▶️',
  migu_skip: '⏭️',
  migu_loop: '🔁',
  migu_loop1: '🔂',
  migu_queue: '📃',
  migu_stop: '⏹️',
};
// tên -> emoji riêng của bot, nạp lúc khởi động
const appEmojis = new Map();

async function loadAppEmojis() {
  try {
    const emojis = await client.application.emojis.fetch();
    appEmojis.clear();
    for (const emoji of emojis.values()) {
      if (emoji.name in BUTTON_EMOJIS) appEmojis.set(emoji.name, emoji);
    }
    console.log(`Emoji nút: dùng ${appEmojis.size}/${Object.keys(BUTTON_EMOJIS).length} ảnh riêng.`);
  } catch (err) {
    console.warn('Không tải được emoji riêng của bot, dùng emoji thường:', err?.message || err);
  }
}

function buttonEmoji(name) {
  const emoji = appEmojis.get(name);
  return emoji ? { id: emoji.id, name: emoji.name, animated: emoji.animated } : BUTTON_EMOJIS[name];
}

// Hàng nút dưới tin "Migu đang hát". disabled = bài đã qua, khoá hết nút.
function buildNowPlayingRow(queue, disabled = false) {
  const button = (id, emojiName, style = ButtonStyle.Secondary) => new ButtonBuilder()
    .setCustomId(`np_${id}`)
    .setEmoji(buttonEmoji(emojiName))
    .setStyle(style)
    .setDisabled(disabled);

  return new ActionRowBuilder().addComponents(
    button('pause', queue.player.paused ? 'migu_play' : 'migu_pause'),
    button('skip', 'migu_skip'),
    button(
      'loop',
      queue.loop === 'track' ? 'migu_loop1' : 'migu_loop',
      queue.loop === 'off' ? ButtonStyle.Secondary : ButtonStyle.Success,
    ),
    button('queue', 'migu_queue'),
    button('stop', 'migu_stop', ButtonStyle.Danger),
  );
}

function buildNowPlaying(queue) {
  const song = queue.songs[0];
  // Bỏ dấu [ ] trong tên bài, không thì làm hỏng cú pháp link [tên](url)
  const title = song.title.replace(/[[\]]/g, '');
  const rest = queue.songs.length - 1;
  const info = [
    durationLabel(song) && `⏱️ ${durationLabel(song)}`,
    rest > 0 ? `📃 Còn ${rest} bài trong hàng đợi` : '📃 Bài cuối rồi~',
  ].filter(Boolean).join(' · ');

  const embed = new EmbedBuilder()
    .setColor(0x1DB954)
    .setTitle('🎤 Migu đang hát ♪')
    .setDescription(`${isUrl(song.url) ? `[${title}](${song.url})` : `**${title}**`}\n${info}`);
  if (song.artwork) embed.setThumbnail(song.artwork);

  return { embeds: [embed], components: [buildNowPlayingRow(queue)] };
}

// Bài cũ đã qua -> khoá nút trên tin "đang hát" của nó để không ai bấm nhầm
function retireNowPlaying(queue) {
  const msg = queue.npMessage;
  if (!msg) return;
  queue.npMessage = null;
  // tin có thể đã bị xoá (lỗi 10008) — bỏ qua
  void msg.edit({ components: [buildNowPlayingRow(queue, true)] }).catch(() => {});
}

// Cập nhật nút (⏸️/▶️, lặp) sau khi trạng thái đổi bằng lệnh hoặc tự động
function refreshNowPlaying(queue) {
  if (!queue.npMessage || !queue.songs[0]) return;
  void queue.npMessage.edit({ components: [buildNowPlayingRow(queue)] }).catch(() => {});
}

// Mã của mỗi lượt phát, gửi kèm track để biết sự kiện 'end' thuộc về lượt nào
let lastPlayId = 0;

function createQueue(guildId, player, textChannelId) {
  const queue = {
    player,
    songs: [],
    textChannelId,
    playing: false,
    filter: 'off',
    loop: 'off',
    volume: 100,
    npMessage: null,
  };
  queues.set(guildId, queue);

  player.on('end', (event) => {
    // replaced: bài bị thay bằng playTrack() khác; cleanup: player bị huỷ -> không làm gì
    if (event.reason === 'replaced' || event.reason === 'cleanup') return;
    if (queues.get(guildId) !== queue) return;

    const song = queue.songs[0];
    // 'end' đến muộn của bài đã /stop -> đừng đụng vào bài mới thêm
    const playId = event.track?.userData?.playId;
    if (!song || (playId !== undefined && playId !== song.playId)) return;

    // Lavalink tự lấy YouTube thất bại (thường do bị chặn IP) -> thử lại bài này qua yt-dlp
    if (event.reason === 'loadFailed' && !song.viaYtdlp && ytdlpTarget(song)) {
      console.warn(`Lavalink không phát được "${song.title}", chuyển sang yt-dlp.`);
      song.viaYtdlp = true;
      void playNext(guildId, { announce: false }).catch((e) => console.error('playNext error:', e));
      return;
    }

    // Lặp 1 bài: hát xong thì hát lại, giữ nguyên tin "đang hát". Bấm skip thì vẫn qua bài.
    if (event.reason === 'finished' && queue.loop === 'track') {
      void playNext(guildId, { announce: false }).catch((e) => console.error('playNext error:', e));
      return;
    }

    // Bài phát xong, bị skip hoặc lỗi hẳn -> phát bài tiếp theo
    const done = queue.songs.shift();
    dropFile(done);
    // Lặp cả hàng đợi: bài vừa xong xếp lại cuối hàng (bài lỗi thì bỏ, tránh lặp lỗi mãi)
    if (queue.loop === 'queue' && event.reason !== 'loadFailed') queue.songs.push(done);
    void playNext(guildId).catch((e) => console.error('playNext error:', e));
  });

  player.on('exception', (event) => {
    // Sau exception Lavalink sẽ gửi 'end' (loadFailed) -> handler ở trên lo phần còn lại
    const ex = event.exception;
    console.error(`Lỗi Lavalink khi phát "${queue.songs[0]?.title}":`, ex?.message, ex?.cause || '');
  });

  player.on('stuck', () => {
    console.warn(`Bài "${queue.songs[0]?.title}" bị kẹt, bỏ qua.`);
    void player.stopTrack().catch(() => {});
  });

  player.on('closed', (event) => {
    console.warn(`Kết nối thoại bị đóng (${event.code}) ${event.reason || ''}`);
  });

  return queue;
}

async function playNext(guildId, { announce = true } = {}) {
  const queue = getQueue(guildId);
  if (!queue) return;

  const song = queue.songs[0];
  if (!song) {
    queue.playing = false;
    retireNowPlaying(queue);
    // Không còn bài nào -> chờ thêm bài một lúc rồi tự rời kênh
    scheduleLeave(guildId, queue, 'idleTimer', IDLE_LEAVE_MS, '🎶 Hết nhạc rồi, Migu về nha~ ♪');
    return;
  }
  queue.playing = true;
  clearTimer(queue, 'idleTimer');

  try {
    const track = await encodeSong(queue.player.node, song);
    // bị /stop hoặc /leave trong lúc chờ yt-dlp
    if (queues.get(guildId) !== queue || queue.songs[0] !== song) {
      dropFile(song);
      return;
    }
    // Độ dài thật của bản sắp phát (bài Spotify/yt-dlp lúc thêm vào chỉ có số ước lượng)
    if (track.info) {
      song.length = track.info.length;
      song.isStream = track.info.isStream;
      song.artwork = song.artwork || track.info.artworkUrl;
    }
    song.playId = ++lastPlayId;
    // paused: false -> bấm ⏸️ rồi ⏭️ thì bài mới vẫn hát, không bị kẹt im lặng
    await queue.player.playTrack({
      track: { encoded: track.encoded, userData: { playId: song.playId } },
      paused: false,
    });
    queue.pausedForEmpty = false;
  } catch (err) {
    const detail = (err?.stderr || '').trim().split('\n').pop() || err?.message || err;
    console.error(`Không phát được "${song.title}":`, detail);
    if (queues.get(guildId) !== queue || queue.songs[0] !== song) {
      dropFile(song);
      return;
    }
    await sendToQueueChannel(queue, `😵 Migu hát không được **${song.title}**, qua bài khác nha~`);
    if (queue.songs[0] !== song) return; // bị /stop trong lúc gửi thông báo
    dropFile(queue.songs.shift());
    return playNext(guildId);
  }

  if (announce && queue.songs[0] === song) {
    retireNowPlaying(queue);
    const msg = await sendToChannel(queue, buildNowPlaying(queue));
    // trong lúc gửi mà đã chuyển bài khác thì tin này cũng là tin cũ -> khoá luôn
    if (queue.songs[0] === song && queues.get(guildId) === queue) queue.npMessage = msg;
    else if (msg) void msg.edit({ components: [buildNowPlayingRow(queue, true)] }).catch(() => {});
  }
}

client.on('voiceStateUpdate', (oldState, newState) => {
  const guild = newState.guild;
  const queue = queues.get(guild.id);
  if (!queue) return;

  // Bot rời kênh mà hàng đợi vẫn còn -> không phải /stop, /leave hay tự rời, tức là bị kick
  if (newState.id === client.user?.id && oldState.channelId && !newState.channelId) {
    void sendToQueueChannel(queue, '😢 Migu bị ngắt khỏi kênh rồi...');
    void destroyQueue(guild.id);
    return;
  }
  checkEmptyChannel(guild);
});

// use the non-deprecated clientReady event in newer discord.js
client.once('clientReady', () => {
  console.log(`Đã đăng nhập với tên ${client.user.tag}`);
  void loadAppEmojis();
});

const QUEUE_PAGE_SIZE = 10;

// Dựng embed + nút cho một trang hàng đợi
function buildQueuePage(queue, page) {
  const songs = queue.songs;
  const totalPages = Math.max(1, Math.ceil(songs.length / QUEUE_PAGE_SIZE));
  const current = Math.min(Math.max(page, 0), totalPages - 1);
  const start = current * QUEUE_PAGE_SIZE;
  const pageSongs = songs.slice(start, start + QUEUE_PAGE_SIZE);

  const lines = pageSongs.map((s, idx) => {
    const globalIndex = start + idx;
    const title = s.title.length > 80 ? s.title.slice(0, 77) + '...' : s.title;
    const duration = durationLabel(s);
    return `${globalIndex === 0 ? '▶️' : `${globalIndex}.`} ${title}${duration ? ` \`${duration}\`` : ''}`;
  });

  const embed = new EmbedBuilder()
    .setColor(0x1DB954)
    .setTitle('🎵 Hàng đợi')
    .setDescription(lines.join('\n') || 'Trống')
    .setFooter({ text: `Trang ${current + 1}/${totalPages} • Tổng cộng ${songs.length} bài` });

  const atStart = current === 0;
  const atEnd = current >= totalPages - 1;
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('queue_first')
      .setLabel('⏮ Đầu')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(atStart),
    new ButtonBuilder()
      .setCustomId('queue_prev')
      .setLabel('◀ Trước')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(atStart),
    new ButtonBuilder()
      .setCustomId('queue_next')
      .setLabel('Tiếp ▶')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(atEnd),
    new ButtonBuilder()
      .setCustomId('queue_last')
      .setLabel('Cuối ⏭')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(atEnd),
  );

  return { embed, row, totalPages, current };
}

// Hiện hàng đợi có nút chuyển trang. ephemeral = chỉ người bấm thấy (nút 📃).
async function showQueue(interaction, queue, ephemeral = false) {
  const flags = ephemeral ? MessageFlags.Ephemeral : undefined;
  if (queue.songs.length === 0) {
    return interaction.reply({ content: '📭 Hàng đợi trống trơn~', flags });
  }

  let page = 0;
  const first = buildQueuePage(queue, page);

  // Nếu chỉ có 1 trang thì không cần nút
  const response = await interaction.reply({
    embeds: [first.embed],
    components: first.totalPages > 1 ? [first.row] : [],
    flags,
    withResponse: true,
  });

  if (first.totalPages <= 1) return;

  // Nghe nút trên chính tin hàng đợi vừa gửi. Đừng dùng collector của interaction: khi mở
  // bằng nút 📃, discord.js lấy nhầm tin "Migu đang hát" (tin chứa nút 📃) để nghe.
  const collector = response.resource.message.createMessageComponentCollector({
    componentType: ComponentType.Button,
    idle: 60000, // nút tự tắt sau 60 giây không dùng
  });

  collector.on('collect', async (i) => {
    if (i.user.id !== interaction.user.id) {
      return i.reply({ content: '🙅 Nút này của người gọi lệnh thôi nha~', flags: MessageFlags.Ephemeral });
    }
    const totalPages = Math.max(1, Math.ceil(queue.songs.length / QUEUE_PAGE_SIZE));
    if (i.customId === 'queue_next') page += 1;
    else if (i.customId === 'queue_prev') page -= 1;
    else if (i.customId === 'queue_first') page = 0;
    else if (i.customId === 'queue_last') page = totalPages - 1;

    const built = buildQueuePage(queue, page);
    page = built.current; // kẹp lại phòng khi hàng đợi thay đổi
    await i.update({ embeds: [built.embed], components: [built.row] });
  });

  collector.on('end', async () => {
    // Hết thời gian -> gỡ nút cho gọn
    try {
      await interaction.editReply({ components: [] });
    } catch (err) {
      // tin nhắn có thể đã bị xoá — bỏ qua
    }
  });
}

// Dừng nhạc và xoá hàng đợi, bot vẫn ở lại kênh (dùng chung cho /stop và nút ⏹️)
async function stopAndClear(guildId, queue) {
  // Xoá hàng đợi trước khi dừng để 'end' không phát bài kế tiếp
  const [stopped] = queue.songs.splice(0);
  queue.pausedForEmpty = false;
  void playNext(guildId).catch((e) => console.error('playNext error:', e)); // hàng đợi trống -> hẹn giờ rời kênh
  // Bỏ luôn trạng thái tạm dừng, không thì bài /play sau đó sẽ im lặng
  await queue.player.update({ track: { encoded: null }, paused: false });
  dropFile(stopped);
}

const LOOP_LABEL = { off: 'tắt lặp', track: 'lặp bài này 🔂', queue: 'lặp cả hàng đợi 🔁' };

// Bấm nút dưới tin "Migu đang hát"
async function handleNowPlayingButton(interaction) {
  const queue = getQueue(interaction.guildId);
  // Tin của bài đã qua (nút lẽ ra đã bị khoá, nhưng phòng khi khoá chưa kịp)
  if (!queue || !queue.npMessage || queue.npMessage.id !== interaction.message.id) {
    return interaction.reply({ content: '🎶 Bài này Migu hát xong rồi~', flags: MessageFlags.Ephemeral });
  }

  const action = interaction.customId.slice('np_'.length);
  if (action === 'queue') return showQueue(interaction, queue, true);

  // Các nút điều khiển chỉ dành cho người đang nghe cùng kênh thoại
  const botChannelId = interaction.guild.members.me?.voice?.channelId;
  if (!botChannelId || interaction.member?.voice?.channelId !== botChannelId) {
    return interaction.reply({ content: '🎧 Vào kênh thoại với Migu mới bấm được nha~', flags: MessageFlags.Ephemeral });
  }

  if (action === 'pause') {
    await queue.player.setPaused(!queue.player.paused);
    queue.pausedForEmpty = false;
    // update() vừa trả lời bấm nút vừa đổi ⏸️ <-> ▶️ trên chính tin đó
    return interaction.update({ components: [buildNowPlayingRow(queue)] });
  }

  if (action === 'loop') {
    queue.loop = LOOP_NEXT[queue.loop];
    await interaction.update({ components: [buildNowPlayingRow(queue)] });
    return interaction.followUp({ content: `🔁 Migu ${LOOP_LABEL[queue.loop]} nha~`, flags: MessageFlags.Ephemeral });
  }

  if (action === 'skip') {
    await queue.player.stopTrack(); // sẽ trigger 'end' (stopped) -> tự phát bài tiếp theo
    return interaction.reply({ content: '⏭️ Qua bài tiếp nè~', flags: MessageFlags.Ephemeral });
  }

  if (action === 'stop') {
    await stopAndClear(interaction.guildId, queue);
    return interaction.reply('⏹️ Migu dừng hát và xoá hàng đợi rồi nha~');
  }
}

// Interaction đã hết hạn (quá 3 giây) hoặc đã được trả lời rồi. Cả hai trường hợp
// đều không thể gửi thêm gì nữa, nên đừng thử lại cho rác log.
const DEAD_INTERACTION_CODES = new Set([10062, 40060]);
const isDeadInteraction = (err) => DEAD_INTERACTION_CODES.has(err?.code);

client.on('interactionCreate', async (interaction) => {
  try {
    await handleInteraction(interaction);
  } catch (err) {
    if (isDeadInteraction(err)) {
      const name = interaction.isChatInputCommand() ? `/${interaction.commandName}` : 'interaction';
      console.warn(`${name}: Discord đã đóng interaction trước khi bot kịp trả lời (code ${err.code}).`);
      return;
    }

    console.error('Lỗi xử lý lệnh:', err);
    try {
      if (interaction.isRepliable()) {
        const msg = '😵 Ối, Migu bị lỗi rồi... thử lại nha~';
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply(msg);
        } else {
          await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
        }
      }
    } catch (e2) {
      if (isDeadInteraction(e2)) return;
      console.error('Không thể gửi thông báo lỗi:', e2);
    }
  }
});

async function handleInteraction(interaction) {
  // Nút chuyển trang của /queue (queue_*) do collector riêng xử lý, ở đây chỉ nhận np_*
  if (interaction.isButton() && interaction.customId.startsWith('np_')) {
    return handleNowPlayingButton(interaction);
  }
  if (!interaction.isChatInputCommand()) return;

  const commandName = interaction.commandName;
  const guild = interaction.guild;
  const member = interaction.member;

  if (!guild) return interaction.reply({ content: '⚠️ Lệnh này chỉ dùng trong server thôi nha~', flags: MessageFlags.Ephemeral });

  if (commandName === 'play') {
    const input = interaction.options.getString('link');
    const voiceChannel = member?.voice?.channel;

    if (!voiceChannel) {
      return interaction.reply({ content: '⚠️ Vào kênh thoại trước đã nha~', flags: MessageFlags.Ephemeral });
    }

    await interaction.deferReply();

    let songs;
    let playlistTitle = null;
    try {
      const result = await resolveTracks(input);
      songs = result.songs;
      playlistTitle = result.playlistTitle;
    } catch (err) {
      console.error(err);
      return interaction.editReply('😵 Migu không mở được link này, kiểm tra lại nha~');
    }

    if (!songs || songs.length === 0) {
      return interaction.editReply('🔍 Migu không tìm thấy bài nào hết~');
    }

    let queue = getQueue(guild.id);

    if (!queue) {
      let player;
      try {
        player = await shoukaku.joinVoiceChannel({
          guildId: guild.id,
          channelId: voiceChannel.id,
          shardId: guild.shardId,
          deaf: true,
        });
      } catch (err) {
        console.error('Không vào được kênh thoại:', err?.message || err);
        await destroyQueue(guild.id);
        return interaction.editReply('😢 Migu không vào được kênh thoại...');
      }

      queue = createQueue(guild.id, player, interaction.channelId);
    }

    const wasIdle = !queue.playing;
    for (const s of songs) queue.songs.push(s);

    if (wasIdle) void playNext(guild.id).catch((e) => console.error('playNext error:', e));

    // Thông báo tuỳ theo thêm playlist hay 1 bài
    if (songs.length > 1) {
      return interaction.editReply(
        `📃 Migu thêm **${songs.length}** bài${playlistTitle ? ` từ **${playlistTitle}**` : ''} rồi nè~` +
        (wasIdle ? `\n🎤 Hát bài đầu: **${songs[0].title}** ♪` : ''),
      );
    }
    if (wasIdle) {
      return interaction.editReply(`🎤 Migu hát liền: **${songs[0].title}** ♪`);
    }
    return interaction.editReply(`➕ Migu thêm **${songs[0].title}** vào hàng đợi (#${queue.songs.length}) nha~`);
  }

  if (commandName === 'skip') {
    const queue = getQueue(guild.id);
    if (!queue || !queue.playing) {
      return interaction.reply({ content: '🎶 Migu đang không hát bài nào~', flags: MessageFlags.Ephemeral });
    }
    await queue.player.stopTrack(); // sẽ trigger 'end' (stopped) -> tự phát bài tiếp theo
    return interaction.reply('⏭️ Qua bài tiếp nè~');
  }

  if (commandName === 'stop') {
    const queue = getQueue(guild.id);
    if (!queue) {
      return interaction.reply({ content: '🎶 Migu đang không ở trong kênh thoại~', flags: MessageFlags.Ephemeral });
    }
    if (!queue.playing) {
      return interaction.reply({ content: '🎶 Migu đang không hát bài nào~', flags: MessageFlags.Ephemeral });
    }
    await stopAndClear(guild.id, queue);
    return interaction.reply('⏹️ Migu dừng hát và xoá hàng đợi rồi nha~');
  }

  if (commandName === 'pause') {
    const queue = getQueue(guild.id);
    if (!queue || !queue.playing) {
      return interaction.reply({ content: '🎶 Migu đang không hát bài nào~', flags: MessageFlags.Ephemeral });
    }
    await queue.player.setPaused(true);
    refreshNowPlaying(queue);
    return interaction.reply('⏸️ Migu nghỉ chút~');
  }

  if (commandName === 'resume') {
    const queue = getQueue(guild.id);
    if (!queue) {
      return interaction.reply({ content: '🎶 Migu đang không ở trong kênh thoại~', flags: MessageFlags.Ephemeral });
    }
    await queue.player.setPaused(false);
    queue.pausedForEmpty = false;
    refreshNowPlaying(queue);
    return interaction.reply('▶️ Hát tiếp nè ♪');
  }

  if (commandName === 'queue') {
    const queue = getQueue(guild.id);
    if (!queue) {
      return interaction.reply('📭 Hàng đợi trống trơn~');
    }
    return showQueue(interaction, queue);
  }

  if (commandName === 'nowplaying') {
    const queue = getQueue(guild.id);
    if (!queue || !queue.playing || !queue.songs[0]) {
      return interaction.reply({ content: '🎶 Migu đang không hát bài nào~', flags: MessageFlags.Ephemeral });
    }
    const fx = queue.filter && queue.filter !== 'off' ? ` (hiệu ứng: ${queue.filter})` : '';
    const duration = durationLabel(queue.songs[0]);
    return interaction.reply(`🎤 Migu đang hát: **${queue.songs[0].title}** ♪${duration ? ` \`${duration}\`` : ''}${fx}`);
  }

  if (commandName === 'filter') {
    const queue = getQueue(guild.id);
    if (!queue) {
      return interaction.reply({ content: '🎶 Migu đang không ở trong kênh thoại~', flags: MessageFlags.Ephemeral });
    }
    const choice = interaction.options.getString('loai');
    if (!(choice in FILTERS)) {
      return interaction.reply({ content: '😵 Hiệu ứng lạ quá~', flags: MessageFlags.Ephemeral });
    }

    // Filter gắn với player nên tự áp cho cả các bài sau, không cần phát lại bài hiện tại
    if (choice === 'off') await queue.player.clearFilters();
    else await queue.player.setFilters(FILTERS[choice]);
    queue.filter = choice;

    const label = choice === 'off' ? 'giọng gốc' : choice;
    return interaction.reply(`🎛️ Migu đổi giọng: **${label}** ♪`);
  }

  if (commandName === 'volume') {
    const queue = getQueue(guild.id);
    if (!queue) {
      return interaction.reply({ content: '🎶 Migu đang không ở trong kênh thoại~', flags: MessageFlags.Ephemeral });
    }
    const level = interaction.options.getInteger('muc');
    if (level === null) {
      return interaction.reply({ content: `🔊 Âm lượng hiện tại: **${queue.volume}%**`, flags: MessageFlags.Ephemeral });
    }

    // Âm lượng gắn với player nên giữ nguyên cho các bài sau, tới khi Migu rời kênh
    await queue.player.setGlobalVolume(level);
    const icon = level > queue.volume ? '🔊' : level < queue.volume ? '🔉' : '🔈';
    queue.volume = level;
    const warn = level > 150 ? ' (to quá có thể bị rè đó nha)' : '';
    return interaction.reply(`${icon} Migu chỉnh âm lượng: **${level}%** ♪${warn}`);
  }

  if (commandName === 'playnext') {
    const queue = getQueue(guild.id);
    if (!queue || queue.songs.length === 0) {
      return interaction.reply({ content: '📭 Hàng đợi trống trơn~', flags: MessageFlags.Ephemeral });
    }
    // Vị trí 0 là bài đang phát; chỉ chọn được từ 1 trở đi
    const n = interaction.options.getInteger('so');
    const maxN = queue.songs.length - 1;
    if (maxN < 1) {
      return interaction.reply({ content: '📭 Chưa có bài nào phía sau để chọn~', flags: MessageFlags.Ephemeral });
    }
    if (n < 1 || n > maxN) {
      return interaction.reply({ content: `🔢 Chọn số từ 1 đến ${maxN} nha (xem /queue)~`, flags: MessageFlags.Ephemeral });
    }
    // Lấy bài ở vị trí n, chèn lên ngay sau bài đang phát (vị trí 1)
    const [picked] = queue.songs.splice(n, 1);
    queue.songs.splice(1, 0, picked);
    return interaction.reply(`⏫ Bài sau Migu hát **${picked.title}** nha~`);
  }

  if (commandName === 'leave') {
    const queue = getQueue(guild.id);
    if (!queue) {
      return interaction.reply({ content: '🎶 Migu đang không ở trong kênh thoại~', flags: MessageFlags.Ephemeral });
    }
    await destroyQueue(guild.id);
    return interaction.reply('👋 39~ Hẹn gặp lại! 🥬');
  }
}

client.on('error', (err) => console.error('Client error:', err));
process.on('unhandledRejection', (reason) => console.error('Unhandled rejection:', reason));

if (!process.env.DISCORD_TOKEN) {
  console.error('❌ Thiếu DISCORD_TOKEN trong file .env — không thể đăng nhập.');
  process.exit(1);
}

client.login(process.env.DISCORD_TOKEN);
