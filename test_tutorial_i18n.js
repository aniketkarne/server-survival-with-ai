// Tests for src/tutorial.js localization + mute behavior.
//
// Run: node test_tutorial_i18n.js
//
// Loads the real src/tutorial.js into a VM sandbox with stubbed DOM, a
// switchable two-locale i18n manager, an Audio-constructor spy, and a
// SoundService spy. No browser required.
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0;
let failed = 0;

function check(name, cond, detail) {
    if (cond) {
        passed++;
        console.log(`  PASS ${name}`);
    } else {
        failed++;
        console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`);
    }
}

function makeElement(id) {
    const el = {
        id,
        style: {},
        textContent: '',
        innerHTML: '',
        className: '',
        children: [],
        classList: {
            _set: new Set(),
            add(...cs) { cs.forEach(c => this._set.add(c)); },
            remove(...cs) { cs.forEach(c => this._set.delete(c)); },
            contains(c) { return this._set.has(c); },
        },
        addEventListener() {},
        appendChild(child) { this.children.push(child); },
        getBoundingClientRect() {
            return { left: 0, top: 0, width: 10, height: 10 };
        },
    };
    return el;
}

function buildSandbox() {
    const elements = {};
    const audioConstructed = [];
    const windowListeners = {};

    const sandbox = {};
    sandbox.console = console;
    sandbox.setTimeout = () => 0; // animation timers are irrelevant here
    sandbox.localStorage = {
        _store: {},
        getItem(k) { return k in this._store ? this._store[k] : null; },
        setItem(k, v) { this._store[k] = String(v); },
        removeItem(k) { delete this._store[k]; },
    };
    sandbox.document = {
        getElementById(id) {
            if (!elements[id]) elements[id] = makeElement(id);
            return elements[id];
        },
        querySelectorAll() { return []; },
        createElement() { return makeElement(''); },
    };
    sandbox.window = {
        addEventListener(type, fn) {
            (windowListeners[type] = windowListeners[type] || []).push(fn);
        },
        dispatchEvent(evt) {
            (windowListeners[evt.type] || []).forEach(fn => fn(evt));
        },
    };
    sandbox.Audio = function Audio(src) {
        audioConstructed.push(src);
        return { play() { return { catch() {} }; } };
    };
    sandbox.STATE = {
        sound: {
            hoverCalls: 0,
            successCalls: 0,
            playMenuHover() { this.hoverCalls++; },
            playSuccess() { this.successCalls++; },
        },
    };

    const dicts = {
        en: {
            tut_welcome_title: 'Welcome EN',
            tut_welcome_text: 'text en',
            tut_welcome_hint: 'hint en',
            tut_complete_title: 'Complete EN',
            tut_complete_text: 'text en',
            tut_complete_hint: 'hint en',
            step_x_of_y: 'Step {step} of {total}',
            next: 'Next EN',
            tut_start_playing: 'Start Playing EN',
        },
        de: {
            tut_welcome_title: 'Willkommen DE',
            tut_welcome_text: 'text de',
            tut_welcome_hint: 'hint de',
            tut_complete_title: 'Fertig DE',
            tut_complete_text: 'text de',
            tut_complete_hint: 'hint de',
            step_x_of_y: 'Schritt {step} von {total}',
            next: 'Weiter DE',
            tut_start_playing: 'Losspielen DE',
        },
    };

    sandbox.i18n = {
        currentLocale: 'en',
        t(key, vars = {}) {
            let text = (dicts[this.currentLocale] && dicts[this.currentLocale][key]) || key;
            Object.keys(vars).forEach(v => {
                text = text.replace(`{${v}}`, vars[v]);
            });
            return text;
        },
        setLocale(locale) {
            this.currentLocale = locale;
            sandbox.window.dispatchEvent({ type: 'localeChanged', detail: locale });
        },
    };

    return { sandbox, audioConstructed, elements };
}

function loadTutorial() {
    const { sandbox, audioConstructed, elements } = buildSandbox();
    const src = fs.readFileSync(path.join(__dirname, 'src', 'tutorial.js'), 'utf8');
    vm.runInNewContext(src, sandbox, { filename: 'src/tutorial.js' });
    return { sandbox, audioConstructed, elements, tutorial: sandbox.window.tutorial };
}

console.log('tutorial i18n + mute tests');

// 1. Steps are built through a function and follow the active locale.
{
    const { sandbox, tutorial } = loadTutorial();
    check('1a buildTutorialSteps exists', typeof sandbox.buildTutorialSteps === 'function',
        'pre-refactor code freezes TUTORIAL_STEPS at load');
    const titleEn = sandbox.buildTutorialSteps()[0].title;
    sandbox.i18n.setLocale('de');
    const titleDe = sandbox.buildTutorialSteps()[0].title;
    check('1b step title follows locale switch', titleEn === 'Welcome EN' && titleDe === 'Willkommen DE',
        `got en=${JSON.stringify(titleEn)} de=${JSON.stringify(titleDe)}`);
    check('1c step shape stable across locales',
        sandbox.buildTutorialSteps().length === 17 &&
        sandbox.buildTutorialSteps()[0].id === 'welcome' &&
        sandbox.buildTutorialSteps()[16].id === 'complete');
}

// 2. Next / Start Playing button labels come from i18n keys, not literals.
{
    const { sandbox, elements, tutorial } = loadTutorial();
    sandbox.i18n.setLocale('de');
    tutorial.start();
    check('2a next button localized', elements['tutorial-next'].textContent === 'Weiter DE',
        `got ${JSON.stringify(elements['tutorial-next'].textContent)}`);
    tutorial.currentStep = 16; // 'complete' step, action 'finish'
    tutorial.showStep();
    check('2b finish button localized', elements['tutorial-next'].textContent === 'Losspielen DE',
        `got ${JSON.stringify(elements['tutorial-next'].textContent)}`);
    check('2c step counter localized', elements['tutorial-step-container'].textContent === 'Schritt 17 von 17',
        `got ${JSON.stringify(elements['tutorial-step-container'].textContent)}`);
}

// 3. localeChanged re-renders the active tutorial.
{
    const { sandbox, elements, tutorial } = loadTutorial();
    tutorial.start();
    check('3a rendered in load locale', elements['tutorial-title'].textContent === 'Welcome EN',
        `got ${JSON.stringify(elements['tutorial-title'].textContent)}`);
    sandbox.i18n.setLocale('de');
    check('3b re-rendered after localeChanged', elements['tutorial-title'].textContent === 'Willkommen DE',
        `got ${JSON.stringify(elements['tutorial-title'].textContent)}`);
}

// 4. Advancing a step never constructs a raw Audio (mute state is respected
//    via SoundService), and the step sound goes through STATE.sound.
{
    const { sandbox, audioConstructed, tutorial } = loadTutorial();
    tutorial.start();
    sandbox.STATE.sound.hoverCalls = 0;
    tutorial.nextStep();
    check('4a no raw Audio on step advance', audioConstructed.length === 0,
        `constructed ${JSON.stringify(audioConstructed)}`);
    check('4b step sound routed through SoundService', sandbox.STATE.sound.hoverCalls === 1,
        `hoverCalls=${sandbox.STATE.sound.hoverCalls}`);
}

// 5. Skip/complete flow still works and reports success sound via SoundService.
{
    const { sandbox, tutorial } = loadTutorial();
    tutorial.start();
    tutorial.skip();
    check('5a skip completes tutorial', tutorial.isActive === false && tutorial.isCompleted());
    check('5b completion sound via SoundService', sandbox.STATE.sound.successCalls === 1);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
