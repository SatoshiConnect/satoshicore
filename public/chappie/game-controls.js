/* Standalone viewer motion controls for the static Chappie page. */
(function () {
  'use strict';
  // The local Rust dashboard has its own controller; this file is for the
  // standalone public /chappie/ viewer only.
  if (!location.pathname.startsWith('/chappie/')) return;
  const state = {
    ready: false, bones: new Map(), base: new Map(), root: null,
    held: new Set(), forwardToggle: false, running: false, phase: 0, yaw: 0,
    action: null, pose: 'neutral', last: 0,
  };
  const sides = ['L', 'R'];
  const qy = (Q, a) => new Q(0, Math.sin(a / 2), 0, Math.cos(a / 2));
  const qx = (Q, a) => new Q(Math.sin(a / 2), 0, 0, Math.cos(a / 2));

  function init() {
    const v = window.__viewer;
    if (!v || !v.ready || !v.model || state.ready) return;
    state.ready = true;
    state.root = { p: v.model.position.clone(), q: v.model.quaternion.clone() };
    v.model.traverse((o) => {
      if (!o.isBone) return;
      state.bones.set(o.name, o);
      state.base.set(o.name, o.quaternion.clone());
    });
  }
  function setJoint(name, x, y, z) {
    const b = state.bones.get(name), base = state.base.get(name);
    if (!b || !base) return;
    const E = b.rotation.constructor, Q = b.quaternion.constructor;
    const delta = new Q().setFromEuler(new E(x, y, z, 'XYZ'));
    b.quaternion.copy(base).multiply(delta);
  }
  function poseAngles() {
    if (state.pose === 'guard') return { hip: -0.08, knee: 0.12, arms: 0.56, head: 0 };
    if (state.pose === 'wave_ready') return { hip: 0, knee: 0, arms: 0, wave: 1.08, head: 0 };
    if (state.pose === 'look_left') return { hip: 0, knee: 0, arms: 0, head: 0.55 };
    return { hip: 0, knee: 0, arms: 0, head: 0 };
  }
  function putPose(p) {
    const r = Math.PI / 180;
    const hip = p.hip || 0, knee = p.knee || 0;
    for (const s of sides) {
      setJoint('Upperleg.3.' + s, hip, 0, 0);
      setJoint('Knee.1.' + s, knee, 0, 0);
      setJoint('Ankle.3.' + s, -(hip + knee), 0, 0);
      setJoint('UpperArm.2.' + s, 0, 0, s === 'L' ? -(p.arms || 0) : (p.wave || p.arms || 0));
    }
    setJoint('Head', 0, p.head || 0, 0);
    void r;
  }
  function animate(dt, now) {
    init();
    if (!state.ready) return;
    const v = window.__viewer, model = v.model;
    const held = state.held;
    const badge = document.getElementById('anim-badge');
    const back = held.has('KeyS');
    const forward = held.has('KeyW') || state.forwardToggle;
    const turn = (held.has('KeyA') ? 1 : 0) - (held.has('KeyD') ? 1 : 0);
    const running = state.running || held.has('ShiftLeft') || held.has('ShiftRight');

    if (state.action) {
      const a = state.action, p = Math.max(0, Math.min(1, (now - a.start) / a.duration));
      const jump = a.type === 'jump';
      const hip = jump ? (p < .20 ? .13 : .04) : -.46;
      const knee = jump ? (p < .20 ? .82 : .44) : .96;
      const arms = jump ? (p < .20 ? .15 : .86) : 1.0;
      putPose({ hip, knee, arms, wave: arms });
      if (jump) {
        model.position.copy(a.position);
        model.position.y += .46 * Math.sin(Math.PI * p);
        model.quaternion.copy(a.quaternion);
      } else {
        const angle = 2 * Math.PI * p, Q = model.quaternion.constructor;
        model.position.copy(a.position);
        model.position.y += .42 * Math.sin(Math.PI * p);
        model.quaternion.copy(a.quaternion).multiply(qx(Q, angle));
      }
      if (badge) { badge.classList.add('on'); badge.classList.remove('walking'); badge.textContent = jump ? 'JUMP · viewer animation' : 'FLIP · viewer animation'; }
      document.querySelectorAll('[data-motion="jump"], [data-motion="flip"]').forEach((b) => b.classList.toggle('on', b.dataset.motion === a.type));
      if (p >= 1) { state.action = null; model.position.copy(a.position); model.quaternion.copy(a.quaternion); }
      return;
    }

    const moving = forward || back || !!turn;
    if (moving) state.phase += dt * (running ? 14.0 : 8.4);
    if (turn) state.yaw += turn * dt * 1.65;
    const p = poseAngles();
    if (moving) {
      const amp = running ? .48 : .34, dir = back ? -1 : 1;
      for (const [s, phase] of [['L', state.phase], ['R', state.phase + Math.PI]]) {
        const h = dir * amp * Math.cos(phase);
        const k = .92 * Math.pow(Math.max(0, Math.sin(phase)), 1.35);
        setJoint('Upperleg.3.' + s, h, 0, 0);
        setJoint('Knee.1.' + s, k, 0, 0);
        setJoint('Ankle.3.' + s, -(h + k), 0, 0);
        const arm = .24 * Math.sin(phase);
        setJoint('UpperArm.2.' + s, 0, 0, s === 'L' ? arm : -arm);
      }
      const Q = model.quaternion.constructor;
      model.quaternion.copy(qy(Q, state.yaw).multiply(state.root.q));
      if (forward || back) {
        const V = model.position.constructor;
        const heading = new V(0, 0, back ? -1 : 1).applyQuaternion(model.quaternion);
        const step = (running ? 3.8 : 1.55) * dt;
        const delta = heading.multiplyScalar(step);
        state.root.p.add(delta);
        if (window.__viewer.camera && window.__viewer.controls) {
          window.__viewer.camera.position.add(delta);
          window.__viewer.controls.target.add(delta);
        }
      }
      model.position.copy(state.root.p);
      model.position.y += .024 * Math.abs(Math.sin(state.phase * 2));
    } else {
      putPose(p);
      model.position.copy(state.root.p);
    }
    const Q = model.quaternion.constructor;
    model.quaternion.copy(qy(Q, state.yaw).multiply(state.root.q));
    if (badge) { badge.classList.toggle('on', true); badge.classList.toggle('walking', moving); badge.textContent = moving ? (running ? 'RUN · moving' : 'WALK · moving') : 'CHAPPIE · ready'; }
    document.querySelectorAll('[data-motion="walk"], [data-motion="run"]').forEach((b) => {
      b.classList.toggle('on', b.dataset.motion === 'run' ? running && forward : !running && forward);
    });
  }
  function beginAction(type) {
    init();
    if (!state.ready) return;
    state.forwardToggle = false;
    state.running = false;
    state.action = { type, start: performance.now(), duration: type === 'jump' ? .82 : 1.55,
      position: window.__viewer.model.position.clone(), quaternion: window.__viewer.model.quaternion.clone() };
    const badge = document.getElementById('anim-badge');
    if (badge) { badge.classList.add('on'); badge.classList.remove('walking'); badge.textContent = type === 'jump' ? 'JUMP' : 'FLIP'; }
  }
  function stop() {
    state.forwardToggle = false; state.running = false; state.held.clear(); state.action = null;
    if (state.ready) { window.__viewer.model.position.copy(state.root.p); window.__viewer.model.quaternion.copy(state.root.q); }
    document.querySelectorAll('#touch-pad button').forEach((b) => b.classList.remove('held'));
    document.querySelectorAll('[data-motion]').forEach((b) => b.classList.remove('on'));
  }
  document.addEventListener('click', (ev) => {
    const b = ev.target.closest && ev.target.closest('button');
    if (!b) return;
    if (b.dataset.motion === 'walk' || b.dataset.motion === 'run') {
      const run = b.dataset.motion === 'run';
      const same = state.forwardToggle && state.running === run;
      state.forwardToggle = !same; state.running = !same && run;
    } else if (b.dataset.motion === 'jump' || b.dataset.motion === 'flip') beginAction(b.dataset.motion);
    else if (b.dataset.motion === 'stop') stop();
    else if (b.dataset.pose) { state.pose = b.dataset.pose; document.querySelectorAll('[data-pose]').forEach((x) => x.classList.toggle('on', x === b)); }
  });
  // Start one-shot moves on touch immediately; mobile browsers may delay click
  // after pointer capture while the virtual pad is being held.
  document.querySelectorAll('[data-motion="jump"], [data-motion="flip"]').forEach((b) => {
    b.addEventListener('pointerdown', (ev) => { ev.preventDefault(); beginAction(b.dataset.motion); });
    b.addEventListener('click', (ev) => { ev.preventDefault(); beginAction(b.dataset.motion); });
  });
  function keyDown(ev) {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(ev.target && ev.target.tagName)) return;
    if (['KeyW','KeyS','KeyA','KeyD','ShiftLeft','ShiftRight'].includes(ev.code)) { ev.preventDefault(); state.held.add(ev.code); }
    if (!ev.repeat && ev.code === 'Space') { ev.preventDefault(); beginAction('jump'); }
    if (!ev.repeat && ev.code === 'KeyF') { ev.preventDefault(); beginAction('flip'); }
  }
  window.addEventListener('keydown', keyDown);
  window.addEventListener('keyup', (ev) => state.held.delete(ev.code));
  window.addEventListener('blur', () => state.held.clear());
  document.querySelectorAll('#touch-pad [data-game-key]').forEach((b) => {
    const down = (ev) => { ev.preventDefault(); b.setPointerCapture && b.setPointerCapture(ev.pointerId); state.held.add(b.dataset.gameKey); b.classList.add('held'); };
    const up = (ev) => { ev.preventDefault(); state.held.delete(b.dataset.gameKey); b.classList.remove('held'); };
    b.addEventListener('pointerdown', down); b.addEventListener('pointerup', up); b.addEventListener('pointercancel', up); b.addEventListener('lostpointercapture', up);
  });
  const rotate = document.getElementById('rotate-button');
  if (rotate) rotate.addEventListener('click', () => {
    const root = document.documentElement;
    if (root.requestFullscreen) root.requestFullscreen().catch(() => {});
    if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(() => {});
  });
  window.__chappieGameReady = init;
  window.__chappieGameAction = beginAction;
  window.__chappieGameTick = (dt) => animate(Math.min(.05, Math.max(0, Number(dt) || .016)), performance.now());
})();
