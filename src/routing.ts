// Sends the new tracks through the new buses as Pro Tools does.
import type { Made } from './luna.ts';
import type { Mix, Point, Session } from './ptx.ts';

type Channel = Made['channel'];

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Give an output its fader, mute and pans, and say whether any of them moves. Pans are left out when LUNA has other ones. */
export async function setLevels(output: Luna.Output, { gain, mute, pans }: Mix, ticks: (samples: number) => number): Promise<boolean> {
  if (gain[0]!.value !== 0 || output.isSend) await output.gain.real.set(gain[0]!.value);
  if (mute[0]!.value === 1) await output.mute.real.set(true);
  const controls = output.pans;
  const sides = pans.length === controls.length ? pans : [];
  for (const [i, pan] of sides.entries()) await controls[i]!.normalized.set((pan[0]!.value + 100) / 200);

  const lanes: { control: Luna.Control; points: Point[] }[] = [{ control: output.gain, points: gain }, { control: output.mute, points: mute }, ...sides.map((points, i) => ({ control: controls[i]!, points }))];
  const moving = lanes.filter((m) => m.points.length > 1);
  for (const { control, points } of moving) {
    // LUNA keeps one point at a tick, and Pro Tools can have two where a value jumps.
    let last = -1;
    await control.automation.insert(points.map((p) => ({ tick: (last = Math.max(last + 1, ticks(p.at))), value: p.value })));
  }
  return moving.length > 0;
}

/**
 * Connect outputs and sends to the buses and folders that receive them. What goes to something that
 * was not imported stays on the output LUNA gave it. Everything is one undo step. Gives the number
 * of sends made.
 */
export async function connect(target: Luna.Session, session: Session, made: readonly Made[], ticks: (samples: number) => number, problems: string[]): Promise<number> {
  const masters = new Map<string, Channel>();
  const inputs = new Map<string, Channel>();
  const isMaster = new Set(session.buses.filter((b) => b.master).map((b) => b.name));
  for (const { channel, name } of made) {
    const route = session.routes.get(name);
    const path = isMaster.has(name) ? route?.outputs[0]?.id : undefined;
    if (path) masters.set(path, channel);
    else if (route?.input) inputs.set(route.input, channel);
  }
  // A Master Fader works on everything in its path, so it goes before whatever the path leads to.
  const receiver = (path: string, from: Channel): Channel | undefined => {
    const master = masters.get(path);
    const to = master && master !== from ? master : inputs.get(path);
    return to === from ? undefined : to;
  };
  // An aux track the user left out is passed by, to where it plays.
  const output = (path: string, from: Channel, passed = new Set<string>()): Channel | undefined => {
    const to = receiver(path, from);
    if (to || passed.has(path)) return to;
    passed.add(path);
    const next = [...session.routes.values()].find((r) => r.input === path)?.outputs[0];
    return next && output(next.id, from, passed);
  };

  const outputs: { main: Luna.Output; to: Channel[]; what: string }[] = [];
  const sends: { send: Luna.Output; to: Channel; preFader: boolean; mix: Mix | undefined; channel: Channel; split: boolean; what: string }[] = [];
  const lost = new Set<string>();
  for (const { channel, name, split } of made) {
    const route = session.routes.get(name);
    if (!route) continue;
    const found = route.outputs.map((path) => output(path.id, channel));
    if (found.some((c) => c)) {
      const to = [...new Set(found.map((c) => c ?? target.master).filter((c) => c !== undefined))];
      outputs.push({ main: channel.main, to, what: `output of ${name}` });
    }
    const taken = new Set<number>();
    for (const { slot, to: path, preFader, mix } of route.sends) {
      const to = receiver(path.id, channel);
      // LUNA has 8 sends and Pro Tools 10.
      const free = [slot, 0, 1, 2, 3, 4, 5, 6, 7].find((i) => i < 8 && !taken.has(i) && !(i !== slot && route.sends.some((s) => s.slot === i)));
      const send = free === undefined ? undefined : channel.outputs.byId(`send_${free}`);
      if (!to || !send) {
        lost.add(`${name} to ${path.name}`);
        continue;
      }
      taken.add(free!);
      sends.push({ send, to, preFader, mix, channel, split: !!split, what: `send from ${name} to ${path.name}` });
    }
  }
  if (lost.size) problems.push(`Sends left out, because what they go to is not imported or LUNA has no slot for them: ${[...lost].join(', ')}`);
  if (!outputs.length && !sends.length) return 0;

  // LUNA adds a destination to the ones there are, so those have to be known to be replaced.
  await Promise.all([...outputs.map((o) => o.main.loadDestinations()), ...sends.flatMap((s) => [s.send.loadDestinations(), s.send.controls.load()])]);
  let done = 0;
  await target.transaction('Set Pro Tools routing', async () => {
    // One that LUNA refuses must not undo the others.
    const attempt = async (what: string, edit: () => Promise<unknown>): Promise<boolean> => {
      try {
        await edit();
        return true;
      } catch (e) {
        problems.push(`LUNA refused the ${what}: ${message(e)}`);
        return false;
      }
    };
    for (const { main, to: [first, ...others], what } of outputs) {
      const there = main.destinations.value ?? [];
      if (!others.length && there.length === 1 && there[0]!.busUid === first!.id) continue; // its folder did it
      await attempt(what, async () => {
        // Adding to one that is not known would play the track twice.
        if (main.assigned && !there.length) throw new Error('it did not say where it plays now');
        await main.retarget(first!.id);
        for (const other of others) await main.assign(other.id);
      });
    }
    for (const { send, to, preFader, mix, channel, split, what } of sends) {
      const made = await attempt(what, async () => {
        await send.assign(to.id);
        await send.enabled.real.set(true);
        await send.preFader.real.set(preFader);
        // A split track's pans were for all of its channels together.
        if (mix && (await setLevels(send, split ? { ...mix, pans: [] } : mix, ticks))) await channel.setAutomationMode('read');
      });
      if (made) done++;
    }
  });
  return done;
}
