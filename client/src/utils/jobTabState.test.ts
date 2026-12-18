// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import {
  getJobTab,
  setJobTab,
  getJobGraphVisible,
  setJobGraphVisible,
  getJobGraphPref,
  getJobCoderPaneView,
  setJobCoderPaneView,
} from './jobTabState';

const JOB_ID = 'job_TEST';
const AGENT_ID = 'agent_TESTCHAN';

describe('jobTabState', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it('returns null when the user has never customized the tab for this job', () => {
    expect(getJobTab(JOB_ID, AGENT_ID)).toBeNull();
  });

  it('round-trips an explicitly-chosen tab for a job', () => {
    setJobTab(JOB_ID, `${AGENT_ID}_terminal_abc`);
    expect(getJobTab(JOB_ID, AGENT_ID)).toBe(`${AGENT_ID}_terminal_abc`);
  });

  it('round-trips a virtual tab id (graph/browser/ssh) so it restores across sessions', () => {
    setJobTab(JOB_ID, `${AGENT_ID}_browser`);
    expect(getJobTab(JOB_ID, AGENT_ID)).toBe(`${AGENT_ID}_browser`);
  });

  it('persists durably to localStorage, not sessionStorage', () => {
    setJobTab(JOB_ID, `${AGENT_ID}_graph`);
    expect(localStorage.getItem(`runhq:job-tab:${JOB_ID}`)).not.toBeNull();
    expect(sessionStorage.getItem(`runhq:job-tab:${JOB_ID}`)).toBeNull();
  });

  it('ignores a stored Files tab — Files is not rendered in job UI and would blank the pane', () => {
    setJobTab(JOB_ID, `${AGENT_ID}_files`);
    expect(getJobTab(JOB_ID, AGENT_ID)).toBeNull();
  });

  it('keeps per-job choices independent', () => {
    setJobTab('job_A', `${AGENT_ID}_graph`);
    setJobTab('job_B', `${AGENT_ID}_browser`);
    expect(getJobTab('job_A', AGENT_ID)).toBe(`${AGENT_ID}_graph`);
    expect(getJobTab('job_B', AGENT_ID)).toBe(`${AGENT_ID}_browser`);
  });

  it('latest explicit choice overwrites the previous one', () => {
    setJobTab(JOB_ID, `${AGENT_ID}_graph`);
    setJobTab(JOB_ID, `${AGENT_ID}_browser`);
    expect(getJobTab(JOB_ID, AGENT_ID)).toBe(`${AGENT_ID}_browser`);
  });

  describe('graph panel visibility', () => {
    // The canvas is no longer what a job opens onto: an untouched job lands on
    // its own work (and, while queued, on the panel that says it has not
    // started). The graph is summoned from the tool tab bar.
    it('defaults to HIDDEN for a job the user has never customized', () => {
      expect(getJobGraphVisible(JOB_ID)).toBe(false);
    });

    it('stays hidden when the user explicitly toggled it off', () => {
      setJobGraphVisible(JOB_ID, false);
      expect(getJobGraphVisible(JOB_ID)).toBe(false);
    });

    it('is shown when the user explicitly toggled it on', () => {
      setJobGraphVisible(JOB_ID, true);
      expect(getJobGraphVisible(JOB_ID)).toBe(true);
    });

    it('round-trips an explicit hide then re-show', () => {
      setJobGraphVisible(JOB_ID, false);
      expect(getJobGraphVisible(JOB_ID)).toBe(false);
      setJobGraphVisible(JOB_ID, true);
      expect(getJobGraphVisible(JOB_ID)).toBe(true);
    });

    it('persists durably to localStorage, per job', () => {
      setJobGraphVisible('job_A', true);
      expect(localStorage.getItem('runhq:job-graph:job_A')).not.toBeNull();
      expect(getJobGraphVisible('job_B')).toBe(false); // untouched job still defaults hidden
    });
  });

  describe('graph pref tri-state (distinguishes explicit choice from default)', () => {
    it('returns null when the user has never expressed a graph preference', () => {
      expect(getJobGraphPref(JOB_ID)).toBeNull();
    });

    it('returns true when the user explicitly toggled graph on', () => {
      setJobGraphVisible(JOB_ID, true);
      expect(getJobGraphPref(JOB_ID)).toBe(true);
    });

    it('returns false when the user explicitly hid graph', () => {
      setJobGraphVisible(JOB_ID, false);
      expect(getJobGraphPref(JOB_ID)).toBe(false);
    });

    it('null pref yields hidden (default) via getJobGraphVisible', () => {
      expect(getJobGraphPref(JOB_ID)).toBeNull();
      expect(getJobGraphVisible(JOB_ID)).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// The coder pane's Chat/Terminal opening view.
//
// Three layers, strongest first:
//   1. the job's OWN explicit choice,
//   2. the carried cross-job default, but ONLY for jobs created after the
//      user last set it,
//   3. nothing — the pane applies its built-in default.
//
// Layer 2's time bound is the whole point of these tests: "open NEW jobs the
// way I left the last one" must not mean "restyle every old job I happen not
// to have opened yet".
// ---------------------------------------------------------------------------

const HOUR = 60 * 60 * 1000;

describe('coder pane view of one job', () => {
  beforeEach(() => localStorage.clear());

  it('has none until this person asks for one, and keeps the latest', () => {
    expect(getJobCoderPaneView('job-1')).toBeNull();
    setJobCoderPaneView('job-1', 'terminal');
    expect(getJobCoderPaneView('job-1')).toBe('terminal');
    setJobCoderPaneView('job-1', 'chat');
    expect(getJobCoderPaneView('job-1')).toBe('chat');
  });

  it('says nothing about any other job', () => {
    setJobCoderPaneView('job-1', 'terminal');
    expect(getJobCoderPaneView('job-2')).toBeNull();
  });

  it('ignores a click on the retired View switch', () => {
    localStorage.setItem('runhq:job-coder-view:job-1', JSON.stringify({ value: 'terminal', updatedAt: Date.now() }));
    expect(getJobCoderPaneView('job-1')).toBeNull();
  });
});
