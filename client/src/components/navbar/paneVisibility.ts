/**
 * Whether the keep-alive pane a component lives in is the one on screen.
 *
 * TabContent keeps every visited pane MOUNTED and hides the inactive ones with
 * `display: none`, so being mounted says nothing about being seen. Anything a
 * pane does to the world outside itself while it is up — claiming the shell's
 * top bar, say (see shell/shellChrome) — must key on this instead, or a hidden
 * pane goes on doing it underneath whichever pane replaced it.
 *
 * Defaults to true: a pane rendered outside the keep-alive host is on screen
 * whenever it is rendered at all.
 */
import { createContext, useContext } from 'react';

export const PaneVisibleContext = createContext(true);

export const usePaneVisible = (): boolean => useContext(PaneVisibleContext);
