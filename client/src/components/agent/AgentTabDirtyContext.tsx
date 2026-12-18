import { createContext, useContext, useEffect, ReactNode } from 'react';

type DirtySetter = (tabId: string, dirty: boolean) => void;

interface ContextValue {
  isAnyDirty: boolean;
  dirtyTabs: Set<string>;
  setDirty: DirtySetter;
}

export const AgentTabDirtyContext = createContext<ContextValue | null>(null);

export const useAgentTabDirty = (): ContextValue => {
  const ctx = useContext(AgentTabDirtyContext);
  if (!ctx) throw new Error('useAgentTabDirty must be used inside AgentTabDirtyContext.Provider');
  return ctx;
};

export function useReportDirty(tabId: string, dirty: boolean): void {
  const { setDirty } = useAgentTabDirty();
  useEffect(() => {
    setDirty(tabId, dirty);
    return () => setDirty(tabId, false);
  }, [tabId, dirty, setDirty]);
}

interface ProviderProps {
  children: ReactNode;
  isAnyDirty: boolean;
  dirtyTabs: Set<string>;
  setDirty: DirtySetter;
}

export function AgentTabDirtyProvider({ children, isAnyDirty, dirtyTabs, setDirty }: ProviderProps) {
  return (
    <AgentTabDirtyContext.Provider value={{ isAnyDirty, dirtyTabs, setDirty }}>
      {children}
    </AgentTabDirtyContext.Provider>
  );
}
