/**
 * PermissionOverrides - Discord-style role selector + per-permission toggles
 *
 * Replaces AgentPermissions, ChannelPermissions, and CategoryPermissions grids.
 *
 * Layout:
 *  - Left panel: roles with overrides (+ @everyone always). "Add Role" button for new ones.
 *  - Right panel: for the selected role, show permission rows with tri-state toggle
 *    (inherit/default ⊘ gray / allow ✓ green / deny ✗ red).
 */

import React, { useEffect, useRef, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useRoleStore, useServerRoles, useChannelOverrides, useCategoryOverrides, useAgentOverrides, useProjectOverrides } from '@runhq/ui';
import type { PermissionFlag, ServerRole } from '@runhq/server-protocol';
import { Check, X, Minus, Plus, Trash2 } from 'lucide-react';

type OverrideState = 'inherit' | 'allow' | 'deny';
type EntityType = 'channel' | 'category' | 'agent' | 'project';

export type PermissionEntry =
  | { type: 'permission'; flag: PermissionFlag; label: string }
  | { type: 'section'; label: string };

interface PermissionOverridesProps {
  entityType: EntityType;
  entityId: string;
  /** Flat map (legacy) or structured entries with section dividers */
  permissions: Partial<Record<PermissionFlag, string>>;
  entries?: PermissionEntry[];
}

export const PermissionOverrides: React.FC<PermissionOverridesProps> = ({
  entityType,
  entityId,
  permissions,
  entries,
}) => {
  const roles = useServerRoles();
  const channelOverrides = useChannelOverrides(entityType === 'channel' ? entityId : null);
  const categoryOverrides = useCategoryOverrides(entityType === 'category' ? entityId : null);
  const agentOverrides = useAgentOverrides(entityType === 'agent' ? entityId : null);
  const projectOverrides = useProjectOverrides(entityType === 'project' ? entityId : null);

  const {
    fetchChannelOverrides, setChannelOverride, removeChannelOverride,
    fetchCategoryOverrides, setCategoryOverride, removeCategoryOverride,
    fetchAgentOverrides, setAgentOverride, removeAgentOverride,
    fetchProjectOverrides, setProjectOverride, removeProjectOverride,
  } = useRoleStore();

  const sortedRoles = [...roles].sort((a, b) => a.position - b.position);
  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);
  const [showAddDropdown, setShowAddDropdown] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const addDropdownRef = useRef<HTMLDivElement>(null);
  const [dropdownPos, setDropdownPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

  const updateDropdownPosition = useCallback(() => {
    if (addButtonRef.current) {
      const rect = addButtonRef.current.getBoundingClientRect();
      setDropdownPos({ top: rect.bottom + 4, left: rect.left });
    }
  }, []);

  // Close dropdown on outside click
  useEffect(() => {
    if (!showAddDropdown) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        addDropdownRef.current && !addDropdownRef.current.contains(target) &&
        addButtonRef.current && !addButtonRef.current.contains(target)
      ) {
        setShowAddDropdown(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showAddDropdown]);

  // Fetch overrides on mount
  useEffect(() => {
    if (entityType === 'channel') fetchChannelOverrides(entityId);
    else if (entityType === 'category') fetchCategoryOverrides(entityId);
    else if (entityType === 'agent') fetchAgentOverrides(entityId);
    else if (entityType === 'project') fetchProjectOverrides(entityId);
  }, [entityType, entityId, fetchChannelOverrides, fetchCategoryOverrides, fetchAgentOverrides, fetchProjectOverrides]);

  const overrides = entityType === 'channel' ? channelOverrides
    : entityType === 'category' ? categoryOverrides
    : entityType === 'agent' ? agentOverrides
    : projectOverrides;

  // Roles visible in the left panel: only roles that have overrides
  const visibleRoles = sortedRoles.filter(
    r => overrides.some(o => o.roleId === r.id)
  );

  // Roles available to add (not visible yet, including @everyone)
  const addableRoles = sortedRoles.filter(
    r => !overrides.some(o => o.roleId === r.id)
  );

  // Auto-select first visible role
  const visibleRoleIds = visibleRoles.map(r => r.id).join(',');
  useEffect(() => {
    const ids = visibleRoleIds.split(',').filter(Boolean);
    if (ids.length > 0 && (!selectedRoleId || !ids.includes(selectedRoleId))) {
      setSelectedRoleId(ids[0]);
    } else if (ids.length === 0) {
      setSelectedRoleId(null);
    }
  }, [visibleRoleIds, selectedRoleId]);

  const getOverrideState = (roleId: string, perm: PermissionFlag): OverrideState => {
    const override = overrides.find(o => o.roleId === roleId);
    if (!override) return 'inherit';
    if (override.allow?.[perm]) return 'allow';
    if (override.deny?.[perm]) return 'deny';
    return 'inherit';
  };

  const cycleOverride = async (roleId: string, perm: PermissionFlag) => {
    const current = getOverrideState(roleId, perm);
    const override = overrides.find(o => o.roleId === roleId);
    const currentAllow = override?.allow || {};
    const currentDeny = override?.deny || {};

    const newAllow = { ...currentAllow };
    const newDeny = { ...currentDeny };

    if (current === 'inherit') {
      newAllow[perm] = true;
      delete newDeny[perm];
    } else if (current === 'allow') {
      delete newAllow[perm];
      newDeny[perm] = true;
    } else {
      delete newAllow[perm];
      delete newDeny[perm];
    }

    if (entityType === 'channel') {
      await setChannelOverride(entityId, roleId, newAllow, newDeny);
    } else if (entityType === 'category') {
      await setCategoryOverride(entityId, roleId, newAllow, newDeny);
    } else if (entityType === 'agent') {
      await setAgentOverride(entityId, roleId, newAllow, newDeny);
    } else {
      await setProjectOverride(entityId, roleId, newAllow, newDeny);
    }
  };

  const removeAllOverrides = async (roleId: string) => {
    if (entityType === 'channel') await removeChannelOverride(entityId, roleId);
    else if (entityType === 'category') await removeCategoryOverride(entityId, roleId);
    else if (entityType === 'agent') await removeAgentOverride(entityId, roleId);
    else await removeProjectOverride(entityId, roleId);
    // If we just removed the selected role, reset selection
    if (selectedRoleId === roleId) {
      setSelectedRoleId(null);
    }
  };

  const addRole = (roleId: string) => {
    // Adding a role means creating an empty override (all inherit/default).
    // We set an empty allow/deny so the override entry exists and the role appears.
    if (entityType === 'channel') setChannelOverride(entityId, roleId, {}, {});
    else if (entityType === 'category') setCategoryOverride(entityId, roleId, {}, {});
    else if (entityType === 'agent') setAgentOverride(entityId, roleId, {}, {});
    else setProjectOverride(entityId, roleId, {}, {});
    setSelectedRoleId(roleId);
    setShowAddDropdown(false);
  };

  // Build entries list: use structured entries if provided, else fall back to flat permissions map
  const resolvedEntries: PermissionEntry[] = entries || (Object.keys(permissions) as PermissionFlag[]).map(flag => ({
    type: 'permission' as const,
    flag,
    label: permissions[flag]!,
  }));

  const selectedRole = sortedRoles.find(r => r.id === selectedRoleId);
  const neutralLabel = entityType === 'channel' ? 'Inherit' : 'Not Set';

  return (
    <div className="flex rounded-lg border border-slate-700 overflow-hidden min-h-[280px]">
      {/* Left panel: role list */}
      <div className="w-44 border-r border-slate-700 bg-slate-900/50 overflow-y-auto shrink-0">
        <div className="px-3 py-2 flex items-center justify-between">
          <span className="text-xs font-medium text-slate-400">
            Roles
          </span>
          {addableRoles.length > 0 && (
            <>
              <button
                ref={addButtonRef}
                onClick={() => {
                  updateDropdownPosition();
                  setShowAddDropdown(!showAddDropdown);
                }}
                className="p-0.5 rounded text-slate-500 hover:text-white hover:bg-slate-700 transition-colors"
                title="Add role"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
              {showAddDropdown && createPortal(
                <div
                  ref={addDropdownRef}
                  className="fixed w-48 bg-slate-800 border border-slate-600 rounded-md shadow-xl z-[100] py-1 max-h-48 overflow-y-auto"
                  style={{ top: dropdownPos.top, left: dropdownPos.left }}
                >
                  {addableRoles.map(role => (
                    <button
                      key={role.id}
                      onClick={() => addRole(role.id)}
                      className="w-full flex items-center gap-2 px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-700 hover:text-white text-left"
                    >
                      <div
                        className="w-3 h-3 rounded-full shrink-0"
                        style={{ backgroundColor: role.color || '#6b7280' }}
                      />
                      <span className="truncate">{role.name}</span>
                    </button>
                  ))}
                </div>,
                document.body
              )}
            </>
          )}
        </div>
        {visibleRoles.map((role) => (
          <div key={role.id} className="flex items-center group">
            <button
              onClick={() => setSelectedRoleId(role.id)}
              className={`flex-1 flex items-center gap-2 px-3 py-2 text-sm text-left transition-colors ${
                selectedRoleId === role.id
                  ? 'bg-slate-700 text-white'
                  : 'text-slate-400 hover:text-white hover:bg-slate-800'
              }`}
            >
              <div
                className="w-3 h-3 rounded-full shrink-0"
                style={{ backgroundColor: role.color || '#6b7280' }}
              />
              <span className="truncate">{role.isEveryone ? '@everyone' : role.name}</span>
            </button>
            <button
              onClick={() => removeAllOverrides(role.id)}
              className="p-1.5 text-slate-600 hover:text-red-400 opacity-0 group-hover:opacity-100 transition-all shrink-0"
              title="Remove overrides"
            >
              <Trash2 className="w-3 h-3" />
            </button>
          </div>
        ))}
      </div>

      {/* Right panel: permission toggles for selected role */}
      <div className="flex-1 overflow-y-auto bg-slate-900/30">
        {selectedRole ? (
          <div className="p-4">
            <div className="flex items-center gap-2 mb-4">
              <div
                className="w-3 h-3 rounded-full"
                style={{ backgroundColor: selectedRole.color || '#6b7280' }}
              />
              <span className="text-white text-sm font-medium">
                {selectedRole.isEveryone ? '@everyone' : selectedRole.name}
              </span>
            </div>
            <div className="space-y-1">
              {resolvedEntries.map((entry, i) => {
                if (entry.type === 'section') {
                  return (
                    <div key={`section-${i}`} className={`${i > 0 ? 'pt-3 mt-2 border-t border-slate-700/50' : ''}`}>
                      <span className="px-2 text-xs font-medium text-slate-400">
                        {entry.label}
                      </span>
                    </div>
                  );
                }
                const state = getOverrideState(selectedRole.id, entry.flag);
                return (
                  <PermissionRow
                    key={entry.flag}
                    label={entry.label}
                    state={state}
                    neutralLabel={neutralLabel}
                    onCycle={() => cycleOverride(selectedRole.id, entry.flag)}
                  />
                );
              })}
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-center h-full text-sm text-slate-500">
            {visibleRoles.length === 0 ? 'No permission overrides. Click + to add a role.' : 'Select a role'}
          </div>
        )}
      </div>
    </div>
  );
};

/** Single permission row with tri-state toggle */
const PermissionRow: React.FC<{
  label: string;
  state: OverrideState;
  neutralLabel: string;
  onCycle: () => void;
}> = ({ label, state, neutralLabel, onCycle }) => {
  return (
    <div className="flex items-center justify-between py-2 px-2 rounded hover:bg-slate-800/50 transition-colors">
      <span className="text-sm text-slate-300">{label}</span>
      <div className="flex items-center gap-1">
        <TriStateButton state={state} neutralLabel={neutralLabel} onCycle={onCycle} />
      </div>
    </div>
  );
};

/** Tri-state toggle: inherit/default (gray ⊘) → allow (green ✓) → deny (red ✗) → inherit/default */
const TriStateButton: React.FC<{
  state: OverrideState;
  neutralLabel: string;
  onCycle: () => void;
}> = ({ state, neutralLabel, onCycle }) => {
  const configs = {
    inherit: {
      bg: 'bg-slate-700 hover:bg-slate-600',
      icon: <Minus className="w-3.5 h-3.5 text-slate-400" />,
      label: neutralLabel,
    },
    allow: {
      bg: 'bg-green-600/20 hover:bg-green-600/30 ring-1 ring-green-500/50',
      icon: <Check className="w-3.5 h-3.5 text-green-400" />,
      label: 'Allow',
    },
    deny: {
      bg: 'bg-red-600/20 hover:bg-red-600/30 ring-1 ring-red-500/50',
      icon: <X className="w-3.5 h-3.5 text-red-400" />,
      label: 'Deny',
    },
  };

  const config = configs[state];

  return (
    <button
      onClick={onCycle}
      className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs transition-all ${config.bg}`}
      title={config.label}
    >
      {config.icon}
      <span className={
        state === 'allow' ? 'text-green-400'
        : state === 'deny' ? 'text-red-400'
        : 'text-slate-400'
      }>
        {config.label}
      </span>
    </button>
  );
};

export default PermissionOverrides;
