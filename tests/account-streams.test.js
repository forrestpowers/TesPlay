import test from 'node:test';
import assert from 'node:assert/strict';
import { accountOf, createAccountStreams, screenOf } from '../server/account-streams.js';

/** Screens of one account on a clock of its own, in seconds. */
function household(stop) {
  let at = 1000;
  const streams = createAccountStreams({ now: () => at * 1000, stop });
  const watch = (screen, { live = true, ...options } = {}) => { const item = { account: 'account', screen, controllers: new Set() }; streams.chosen(item, { live, ...options }); streams.served(item); return item; };
  /** Lets time pass while these are served every five seconds. */
  const pass = (seconds, ...served) => { for (const end = at + seconds; at < end;) { at = Math.min(end, at + 5); for (const item of served) streams.served(item); } };
  const renew = (item) => { streams.opened(item); streams.served(item); };
  return { ...streams, watch, pass, renew };
}
const ANOTHER = /^Another screen started watching/, SOMEBODY = /^The provider keeps ending this stream/;

test('the screen where something was chosen last keeps the stream', () => {
  const { watch, pass, ended, stays, taken, renew } = household(), older = watch('one');
  pass(100, older); assert.equal(ended(older), null, 'nobody else is watching: its address may have run out'); renew(older);
  const newer = watch('two');
  pass(5, newer); assert.equal(stays(older), null, 'it has not ended yet');
  assert.match(ended(older), ANOTHER); assert.match(stays(older), ANOTHER); assert.match(taken(older), ANOTHER);
  assert.equal(taken(newer), null); pass(200, newer); assert.match(stays(older), ANOTHER); assert.match(taken(older), ANOTHER);
  // Going on by itself does not make a screen the last to have chosen. Somebody asking for it there does.
  const again = watch('two', { again: true }); assert.match(taken(older), ANOTHER);
  const asked = watch('one'); pass(3, asked); assert.equal(taken(asked), null); assert.match(ended(again), ANOTHER);
});

test('when what an older one opened has ended the newer one, it is the older one that stops', () => {
  const { watch, pass, ended, stays, opened, renew, seen } = household(), film = watch('one', { live: false });
  pass(4); seen(film); const channel = watch('two'); pass(20, channel);
  // The film had nothing open at that moment, and reads on.
  assert.equal(stays(film), null); renew(film); pass(3);
  assert.equal(ended(channel), null); renew(channel); assert.match(stays(film), ANOTHER);
  // Asked for again there, it is the newer one.
  const asked = watch('one', { live: false }); opened(asked); pass(3); assert.match(ended(channel), ANOTHER); assert.equal(stays(asked), null);
});

test('a stream may go on once nobody watches the newer one any more', () => {
  const { watch, pass, ended, closed, stays } = household(), older = watch('one'), newer = watch('two');
  pass(5, newer); assert.match(ended(older), ANOTHER);
  closed(newer); assert.equal(stays(older), null);
  // A page that disappeared without a word.
  watch('three'); assert.match(stays(older), ANOTHER); pass(29); assert.match(stays(older), ANOTHER); pass(1); assert.equal(stays(older), null);
  // A film is sent in one long transfer.
  const film = watch('four', { live: false }); film.controllers.add({}); pass(300); assert.match(stays(older), ANOTHER);
});

test('a film that is converted stops when it ends what was chosen after it', () => {
  // The transcoder opens the film anew by itself. Nothing shows of that but the end of the other stream.
  const stopped = [], { watch, pass, ended, renew, stays, taken } = household((item) => stopped.push(item));
  const convert = (screen) => { const film = watch(screen, { live: false, converted: true }); film.controllers.add({}); return film; };
  const film = convert('one'); pass(100, film); const channel = watch('two'); pass(9, film, channel);
  assert.equal(stays(film), null); assert.equal(ended(channel), null); assert.deepEqual(stopped, [film]); assert.match(stays(film), ANOTHER); assert.match(taken(film), ANOTHER);
  film.controllers.clear(); renew(channel); pass(300, channel); assert.equal(stays(channel), null); assert.match(taken(film), ANOTHER);
  // One that was chosen later keeps the stream, and one that is not running any more has ended nothing.
  const later = convert('one'); pass(4, later); assert.match(ended(channel), ANOTHER); assert.equal(stays(later), null);
  const next = watch('two'); later.controllers.clear(); pass(120, next); assert.equal(ended(next), null); assert.deepEqual(stopped, [film]);
});

test('a film that is converted shows after a minute without a pause that two streams are allowed', () => {
  // The transcoder has some of the film ahead, and goes on for a while when the provider has ended it.
  const both = (seconds, pause = 0) => {
    const { watch, pass, ended, stays } = household(() => {}), film = watch('one', { live: false, converted: true }); film.controllers.add({}); pass(5, film); const channel = watch('two');
    pass(seconds / 2, film, channel); pass(pause, channel); pass(seconds / 2, film, channel); ended(channel); return !stays(film);
  };
  assert.deepEqual([both(50), both(70), both(70, 20), both(130, 20)], [false, true, false, true]);
});

test('the provider is asked how many streams it allows once there is a second screen', () => {
  const { watch, pass, unsure, allows, stays, ended } = household(), one = watch('one'), second = { account: 'account', screen: 'two' };
  assert.deepEqual([unsure(one), unsure({ account: 'other', screen: 'two' }), unsure(second), unsure(second)], [false, false, true, false]);
  allows(second, NaN); const two = watch('two'); assert.match(ended(one), ANOTHER); allows(second, 2); assert.equal(stays(one), null);
  const three = watch('three'); pass(5, two, three); assert.match(stays(one), ANOTHER); assert.equal(stays(two), null);
  allows(second, 1); assert.equal(ended(two), null, 'fewer than it was seen to serve');
  pass(12 * 3600 - 10, two, three); assert.equal(unsure(second), false); pass(5, two, three); assert.equal(unsure(second), true);
  // With 0 it sets no limit.
  allows(second, 0); const four = watch('four'); pass(5, two, three, four); assert.equal(ended(one), null); assert.equal(ended(two), null);
});

test('an account that serves screens side by side allows as many', () => {
  const { watch, pass, ended, stays, renew } = household(), one = watch('one'), two = watch('two');
  pass(25, one, two); assert.match(ended(two) ?? ended(one), ANOTHER, 'the provider may only be slow to end it');
  renew(one); renew(two); pass(30, one, two); assert.equal(ended(one), null); renew(one); assert.equal(ended(two), null); renew(two);
  // A third one is too many: the oldest stops, and the other two are left alone.
  const three = watch('three'); pass(5, two, three);
  assert.match(ended(one), ANOTHER); assert.equal(stays(two), null); assert.equal(ended(two), null);
  // Films are read in pieces, and each of them is opened anew.
  const films = household(), left = films.watch('one', { live: false }); films.pass(3); const right = films.watch('two', { live: false });
  for (let i = 1; i <= 5; i++) { films.pass(8); if (i === 3) assert.match(films.taken(left), ANOTHER); films.renew(left); films.renew(right); }
  assert.equal(films.ended(left), null); assert.equal(films.taken(left), null);
  // One served after the other shows nothing.
  const other = household(), first = other.watch('one'); other.pass(60, first); const second = other.watch('two'); other.pass(60, second);
  other.renew(first); other.pass(5, first); assert.equal(other.ended(second), null); other.renew(second); assert.match(other.stays(first), ANOTHER);
});

test('a stream that ends again right after it was opened is left to whoever does that', () => {
  const { watch, pass, ended, renew, opened, stays, taken } = household(), channel = watch('one');
  const taking = (item, after) => { pass(after); const reason = ended(item); assert.equal(ended(item), reason); return reason; };
  pass(300, channel); assert.equal(taking(channel, 1), null); renew(channel);
  for (const after of [3, 8]) { assert.equal(taking(channel, after), null); renew(channel); }
  assert.match(taking(channel, 5), SOMEBODY); assert.match(stays(channel), SOMEBODY);
  // The player's own attempts are no reason to begin anew; somebody asking for it is.
  assert.match(taken(watch('one', { again: true })), SOMEBODY); const asked = watch('one'); assert.equal(taken(asked), null);
  // One the provider refuses from the start is not taken by anybody.
  assert.equal(taking(asked, 3), null); opened(asked); assert.equal(taking(asked, 2), null); renew(asked); assert.equal(taking(asked, 3), null);
  // Addresses that run out every half minute are renewed for as long as it takes.
  for (let i = 0; i < 20; i++) { renew(asked); pass(30, asked); assert.equal(ended(asked), null); }
  // Films are read in many pieces, and providers break them off for other reasons, too.
  const film = watch('one', { live: false }); let cuts = 0; while (!taking(film, 4)) { renew(film); cuts++; } assert.equal(cuts, 5);
});

test('a choice counts from when it was asked for', () => {
  const { watch, pass, ended, stays, taken } = household(), before = 1000_000; pass(3);
  // A film was tapped first, but it took the provider so long that somebody went for a channel instead.
  const channel = watch('one'); pass(2, channel); watch('one', { live: false, asked: before }); pass(20, channel);
  const other = watch('two'); pass(4, other); assert.match(ended(channel), ANOTHER); assert.match(taken(channel), ANOTHER); assert.equal(stays(other), null);
});

test('a gap in the connection of the only screen is nobody else', () => {
  const { watch, pass, ended, renew, stays } = household(), channel = watch('one');
  // The address ran out while nobody asked for anything.
  for (let i = 0; i < 12; i++) { pass(4, channel); pass(14); assert.equal(ended(channel), null); renew(channel); }
  // What was asked for under the address before is refused after the new one is there.
  for (let i = 0; i < 12; i++) { pass(2, channel); assert.equal(ended(channel, 1000), null); } assert.equal(stays(channel), null);
  let cuts = 0; do { renew(channel); pass(7, channel); cuts++; } while (!ended(channel) && cuts < 20); assert.equal(cuts, 3);
});

test('a film that TesPlay looks into for its details has not taken the stream', () => {
  const { watch, pass, ended, renew, looked, stays } = household(), channel = watch('one'), phone = { account: 'account', screen: 'phone' };
  for (let i = 0; i < 12; i++) { looked(phone); pass(6, channel); assert.equal(ended(channel), null); renew(channel); pass(6, channel); }
  // Once nobody looks any more it is somebody else, also when that began meanwhile.
  let cuts = 0; do { renew(channel); pass(7); cuts++; } while (!ended(channel) && cuts < 20);
  assert.equal(cuts, 5); assert.match(stays(channel), SOMEBODY);
  looked({ account: 'nobody watches here', screen: 'phone' });
});

test('screens are told apart by their page, and accounts by who is signed in at the provider', () => {
  assert.equal(screenOf({ headers: { 'x-tesplay-screen': 'k3j9x2m1q' }, session: { id: 'session' } }), 'k3j9x2m1q');
  for (const headers of [{}, { 'x-tesplay-screen': 'no\nname' }, undefined]) assert.equal(screenOf({ headers, session: { id: 'session' } }), 'session');
  const account = (url, username) => accountOf({ config: { url, username } });
  assert.equal(account('http://panel.example:8080/', 'viewer'), account('http://panel.example:8080/player_api.php', 'viewer'));
  assert.notEqual(account('http://panel.example:8080', 'viewer'), account('http://panel.example:8080', 'other'));
  const { chosen, opened, served, seen, ended, stays, taken, closed } = createAccountStreams(), unknown = { account: 'after a restart', screen: 'one' };
  for (const tell of [opened, served, seen, closed]) tell(unknown);
  assert.deepEqual([ended(unknown), stays(unknown), taken(unknown)], [null, null, null]);
  chosen({ account: 'after a restart', screen: 'two' }); assert.equal(taken(unknown), null);
});

test('whatever is chosen where and when, it comes to rest with the last choice playing', () => {
  for (let seed = 1; seed <= 300; seed++) {
    let at = 1000, state = seed; const random = (to) => { state = Math.imul(state, 1103515245) + 12345 >>> 0; return (state >>> 16) % to; };
    const streams = createAccountStreams({ now: () => at * 1000, stop: (item) => { item.controllers.clear(); } }), screens = [0, 1, 2].map((screen) => ({ screen, item: null, next: 0 }));
    let holds = null, signIns = 0, last = null, quietSince = 0;
    // The provider lets the newest stream end the one before it. A channel is asked for every few seconds, a film now and
    // then, and one that is converted all the time: by the transcoder, which opens it anew without asking anybody.
    const open = (screen) => { holds = screen; signIns++; streams.served(screen.item); };
    for (let turn = 0; turn < 8; turn++) {
      const screen = last = screens[random(3)], live = random(3) > 0;
      if (screen.item) streams.closed(screen.item);
      const converted = !live && random(2) > 0 && !screens.some((one) => one !== screen && one.item?.converted);
      screen.item = { account: 'account', screen: screen.screen, live, converted, controllers: new Set(converted ? [{}] : []) }; streams.chosen(screen.item, { live, converted }); open(screen); screen.next = at + 1 + random(6);
      const length = turn === 7 ? 400 : random(2) ? 1 + random(12) : 15 + random(100);
      for (const end = at + length; at < end; at++) for (const one of screens) {
        if (!one.item || at < one.next) continue;
        if (one.item.converted) {
          if (!one.item.controllers.size) { streams.closed(one.item); one.item = null; quietSince = at; }
          else if (holds === one) { streams.served(one.item); one.next = at + 1; one.gone = 0; }
          else if (!(one.gone ||= at + 3 + random(15)) || at >= one.gone) { open(one); if (one !== last) quietSince = at; }
          continue;
        }
        one.next = at + (one.item.live ? 2 + random(6) : 5 + random(20));
        if (streams.stays(one.item) || holds !== one && streams.ended(one.item)) { streams.closed(one.item); one.item = null; quietSince = at; continue; }
        if (holds === one && one.item.live) streams.served(one.item); else { streams.opened(one.item); open(one); if (one !== last) quietSince = at; }
      }
    }
    assert.ok(last.item && holds === last, `the last choice plays (${seed})`);
    assert.equal(screens.filter(({ item }) => item).length, 1, `and nothing else (${seed})`); assert.ok(at - quietSince > 300, `soon (${seed})`); assert.ok(signIns < 60);
  }
});
