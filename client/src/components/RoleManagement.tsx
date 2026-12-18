/**
 * RoleManagement - Discord-style two-panel role management UI
 *
 * Left panel: scrollable role list with add button
 * Right panel: edit role with Display / Permissions / Members tabs
 */

import React, { useState, useEffect, useRef } from 'react';
import { Plus, Trash2, Shield, MessageSquare, Eye, Bot, Briefcase, FolderCog, ShieldCheck } from 'lucide-react';
import { useRoleStore, useServerRoles } from '@runhq/ui';
import type { ServerRole, PermissionFlag } from '@runhq/server-protocol';

/** Permission metadata: label, description, and category grouping */
const PERMISSION_META: Partial<Record<PermissionFlag, { label: string; description: string; category: string }>> = {
  administrator: {
    label: 'Administrator',
    description: 'Members with this permission have every permission and also bypass channel-specific or category-specific permission overrides.',
    category: 'General',
  },
  view_channel: {
    label: 'View Channels',
    description: 'Allows members to view text channels and see channel content.',
    category: 'General',
  },
  send_messages: {
    label: 'Send Messages',
    description: 'Allows members to send messages in text channels.',
    category: 'Text',
  },
  manage_messages: {
    label: 'Manage Messages',
    description: 'Allows members to delete or pin messages from other members.',
    category: 'Text',
  },
  mention_everyone: {
    label: 'Mention @everyone',
    description: 'Allows members to use @everyone to notify all members in a channel.',
    category: 'Text',
  },
  pin_messages: {
    label: 'Pin Messages',
    description: 'Allows members to pin messages in a text channel.',
    category: 'Text',
  },
  manage_channel: {
    label: 'Manage Channels',
    description: 'Allows members to create, edit, and delete channels.',
    category: 'Management',
  },
  manage_category: {
    label: 'Manage Categories',
    description: 'Allows members to create, edit, and reorder channel categories.',
    category: 'Management',
  },
  manage_roles: {
    label: 'Manage Roles',
    description: 'Allows members to create, edit, and assign roles to other members.',
    category: 'Management',
  },
  view_jobs: {
    label: 'See everyone’s jobs',
    description: 'Open any team job: its conversation, terminals and graph. Off: only their own jobs. Everyone sees every job’s status.',
    category: 'Jobs',
  },
  manage_jobs: {
    label: 'Manage everyone’s jobs',
    description: 'Start, resume, archive, end and delete any job. A member always manages their own jobs.',
    category: 'Jobs',
  },
  view_agent: {
    label: 'View Agents',
    description: 'Allows members to see agents and their activity.',
    category: 'Agents',
  },
  interact_agent: {
    label: 'Interact with Agents',
    description: 'Allows members to send messages to and interact with agents.',
    category: 'Agents',
  },
  manage_agent: {
    label: 'Manage Agents',
    description: 'Allows members to configure agent settings and behavior.',
    category: 'Agents',
  },
  delete_agent: {
    label: 'Delete Agents',
    description: 'Allows members to permanently remove agents from the server.',
    category: 'Agents',
  },
  manage_project: {
    label: 'Manage Projects',
    description: 'Allows members to create, edit, and delete projects.',
    category: 'Management',
  },
  manage_todos: {
    label: 'Manage Todos',
    description: 'Allows members to create, edit, and delete todos.',
    category: 'Management',
  },
};

/** Category display order and icons */
const CATEGORY_CONFIG: { name: string; icon: React.ReactNode }[] = [
  { name: 'General', icon: <Eye className="w-4 h-4" /> },
  { name: 'Text', icon: <MessageSquare className="w-4 h-4" /> },
  { name: 'Jobs', icon: <Briefcase className="w-4 h-4" /> },
  { name: 'Agents', icon: <Bot className="w-4 h-4" /> },
  { name: 'Management', icon: <FolderCog className="w-4 h-4" /> },
];

/** Group permissions by category in display order */
function getGroupedPermissions() {
  const groups: { name: string; icon: React.ReactNode; permissions: PermissionFlag[] }[] = [];
  for (const cat of CATEGORY_CONFIG) {
    const perms = (Object.keys(PERMISSION_META) as PermissionFlag[]).filter(
      (p) => PERMISSION_META[p]?.category === cat.name
    );
    if (perms.length > 0) {
      groups.push({ name: cat.name, icon: cat.icon, permissions: perms });
    }
  }
  return groups;
}

const PERMISSION_GROUPS = getGroupedPermissions();

const COLOR_PRESETS = [
  '#1abc9c', '#2ecc71', '#3498db', '#9b59b6', '#e91e63',
  '#f1c40f', '#e67e22', '#e74c3c', '#95a5a6', '#607d8b',
  '#11806a', '#1f8b4c', '#206694', '#71368a', '#ad1457',
  '#c27c0e', '#a84300', '#992d22', '#979c9f', '#546e7a',
];

type Tab = 'display' | 'permissions' | 'members';

/** Toggle switch component */
const Toggle: React.FC<{ checked: boolean; onChange: () => void }> = ({ checked, onChange }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    onClick={onChange}
    className={`relative h-5 w-9 shrink-0 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-300 ${
      checked ? 'bg-blue-300' : 'bg-slate-700'
    }`}
  >
    <span
      className={`block h-4 w-4 rounded-full transition-transform ${
        checked ? 'translate-x-[18px] bg-slate-900' : 'translate-x-[2px] bg-slate-400'
      }`}
    />
  </button>
);

interface RoleManagementProps {
  members?: { user: { id: string; name?: string; email?: string } }[];
}

export const RoleManagement: React.FC<RoleManagementProps> = ({ members = [] }) => {
  const roles = useServerRoles();
  const { createRole, updateRole, deleteRole, assignRole, unassignRole, fetchRoles } = useRoleStore();
  const userRoleMap = useRoleStore((s) => s.userRoleMap);

  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<Tab>('display');
  const [editName, setEditName] = useState('');
  const [customColor, setCustomColor] = useState('');
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setLoading(true);
    fetchRoles().finally(() => setLoading(false));
  }, [fetchRoles]);

  const sortedRoles = [...roles].sort((a, b) => a.position - b.position);
  const selectedRole = roles.find((r) => r.id === selectedRoleId) ?? null;

  // Sync editName when selected role changes
  useEffect(() => {
    if (selectedRole) {
      setEditName(selectedRole.name);
      setCustomColor(selectedRole.color || '');
    }
  }, [selectedRole?.id, selectedRole?.name, selectedRole?.color]);

  const handleCreate = async () => {
    setCreating(true);
    try {
      const color = COLOR_PRESETS[roles.length % COLOR_PRESETS.length];
      const id = await createRole('new role', color, { view_channel: true, send_messages: true });
      await fetchRoles();
      if (id) {
        setSelectedRoleId(id);
        setActiveTab('display');
        setTimeout(() => nameInputRef.current?.select(), 50);
      }
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (roleId: string) => {
    await deleteRole(roleId);
    if (selectedRoleId === roleId) setSelectedRoleId(null);
    fetchRoles();
  };

  const handleNameCommit = async () => {
    if (!selectedRole || editName.trim() === selectedRole.name) return;
    if (!editName.trim()) {
      setEditName(selectedRole.name);
      return;
    }
    await updateRole(selectedRole.id, { name: editName.trim() });
    fetchRoles();
  };

  const handleColorSelect = async (color: string) => {
    if (!selectedRole) return;
    setCustomColor(color);
    await updateRole(selectedRole.id, { color });
    fetchRoles();
  };

  const handleCustomColorCommit = async () => {
    if (!selectedRole || !customColor.match(/^#[0-9a-fA-F]{6}$/)) return;
    await updateRole(selectedRole.id, { color: customColor });
    fetchRoles();
  };

  const handleTogglePermission = async (role: ServerRole, perm: PermissionFlag) => {
    const current = role.permissions[perm] ?? false;
    await updateRole(role.id, {
      permissions: { ...role.permissions, [perm]: !current },
    });
    fetchRoles();
  };

  const handleAssignToggle = async (roleId: string, userId: string, isAssigned: boolean) => {
    if (isAssigned) {
      await unassignRole(userId, roleId);
    } else {
      await assignRole(userId, roleId);
    }
    fetchRoles();
  };

  // Loading state
  if (loading) {
    return (
      <div className="text-center py-16 text-slate-500">
        <div className="w-8 h-8 border-2 border-slate-600 border-t-slate-300 rounded-full animate-spin mx-auto mb-3" />
        <p className="text-sm">Loading roles...</p>
      </div>
    );
  }

  // Empty state: no roles at all
  if (roles.length === 0) {
    const serverConnected = !!window.server?.roles?.create;
    return (
      <div className="text-center py-16 text-slate-500">
        <Shield className="w-10 h-10 mx-auto mb-2 opacity-30" />
        <p className="text-sm">{serverConnected ? 'No roles configured' : 'Server not connected'}</p>
        {serverConnected && (
          <button
            onClick={handleCreate}
            disabled={creating}
            className="mt-4 mx-auto inline-flex h-8 items-center gap-1.5 rounded-lg bg-blue-300 px-3.5 text-xs font-semibold text-slate-950 hover:bg-blue-200 disabled:opacity-50 transition-colors"
          >
            {creating ? (
              <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            ) : (
              <Plus className="w-4 h-4" />
            )}
            Create Role
          </button>
        )}
        {!serverConnected && (
          <p className="mt-2 text-xs text-slate-600">Ensure the server is running and try refreshing the page.</p>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-1 min-h-0 gap-6">
      {/* Left Panel — Role List */}
      <div className="w-56 shrink-0 flex flex-col">
        <div className="flex items-center justify-between mb-3">
          {/* The page's own header says "Roles"; the list only needs its verb. */}
          <h3 className="sr-only">Roles</h3>
          <button
            onClick={handleCreate}
            className="-ml-2 inline-flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-blue-300 hover:bg-slate-700/60 hover:text-blue-200 transition-colors"
            title="Create Role"
          >
            <Plus className="w-3.5 h-3.5" />
            New role
          </button>
        </div>
        <div className="flex-1 overflow-y-auto space-y-0.5">
          {sortedRoles.map((role) => {
            const isSelected = role.id === selectedRoleId;
            return (
              <button
                key={role.id}
                onClick={() => {
                  setSelectedRoleId(role.id);
                  setActiveTab('display');
                }}
                className={`w-full flex items-center gap-2.5 px-3 py-2 text-left text-sm rounded-lg transition-colors ${
                  isSelected
                    ? 'bg-slate-700 text-white'
                    : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                }`}
              >
                <div
                  className="w-3 h-3 rounded-full shrink-0"
                  style={{ backgroundColor: role.color || '#6b7280' }}
                />
                <span className="truncate flex-1">
                  {role.isEveryone ? '@everyone' : role.name}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Right Panel — Edit Role */}
      <div className="flex-1 flex flex-col min-w-0">
        {!selectedRole ? (
          <div className="flex-1 flex items-center justify-center text-slate-500 text-sm">
            <div className="text-center">
              <ShieldCheck className="w-12 h-12 mx-auto mb-3 opacity-20" />
              <p>Select a role to edit</p>
            </div>
          </div>
        ) : (
          <>
            {/* Header + Tabs */}
            <div className="flex items-center gap-4 border-b border-slate-700 mb-4">
              <h3 className="text-[15px] font-semibold text-slate-100 shrink-0">
                {selectedRole.isEveryone ? '@everyone' : selectedRole.name}
              </h3>
              <div className="flex -mb-px">
                {(['display', 'permissions', ...(selectedRole.isEveryone ? [] : ['members'])] as Tab[]).map((tab) => (
                  <button
                    key={tab}
                    onClick={() => setActiveTab(tab)}
                    className={`px-4 py-2.5 text-sm font-medium capitalize transition-colors border-b-2 ${
                      activeTab === tab
                        ? 'border-blue-300 text-slate-100'
                        : 'border-transparent text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {tab}
                  </button>
                ))}
              </div>
            </div>

            {/* Tab Content */}
            <div className="flex-1 overflow-y-auto">
              {activeTab === 'display' && (
                <div className="space-y-6 max-w-lg">
                  {/* Role Name */}
                  <div>
                    <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">
                      Role Name
                    </label>
                    <input
                      ref={nameInputRef}
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                      onBlur={handleNameCommit}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          handleNameCommit();
                          (e.target as HTMLInputElement).blur();
                        }
                      }}
                      disabled={selectedRole.isEveryone}
                      className="w-full bg-slate-900 text-slate-100 text-sm px-3 h-9 rounded-lg border border-slate-600 outline-none focus:border-blue-300 disabled:opacity-50 disabled:cursor-not-allowed"
                    />
                  </div>

                  {/* Color Picker */}
                  <div>
                    <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2">
                      Role Color
                    </label>
                    <div className="grid grid-cols-10 gap-1.5">
                      {COLOR_PRESETS.map((c) => {
                        const isActive = (selectedRole.color || '').toLowerCase() === c.toLowerCase();
                        return (
                          <button
                            key={c}
                            onClick={() => handleColorSelect(c)}
                            className={`w-7 h-7 rounded border-2 transition-all ${
                              isActive ? 'border-white scale-110' : 'border-transparent hover:border-slate-500'
                            }`}
                            style={{ backgroundColor: c }}
                          />
                        );
                      })}
                    </div>
                    {/* Custom hex input */}
                    <div className="flex items-center gap-2 mt-3">
                      <div
                        className="w-7 h-7 rounded border border-slate-600 shrink-0"
                        style={{ backgroundColor: customColor.match(/^#[0-9a-fA-F]{6}$/) ? customColor : '#000' }}
                      />
                      <input
                        value={customColor}
                        onChange={(e) => setCustomColor(e.target.value)}
                        onBlur={handleCustomColorCommit}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleCustomColorCommit();
                        }}
                        placeholder="#hex"
                        className="w-28 bg-slate-900 text-slate-100 text-sm px-2 h-8 rounded-lg border border-slate-600 outline-none focus:border-blue-300 font-mono"
                      />
                    </div>
                  </div>

                  {/* Delete */}
                  {!selectedRole.isEveryone && (
                    <div className="pt-4 border-t border-slate-700">
                      <button
                        onClick={() => handleDelete(selectedRole.id)}
                        className="flex items-center gap-2 text-sm text-red-400 hover:text-red-300 transition-colors"
                      >
                        <Trash2 className="w-4 h-4" />
                        Delete Role
                      </button>
                    </div>
                  )}
                </div>
              )}

              {activeTab === 'permissions' && (
                <div className="space-y-6 max-w-2xl">
                  {PERMISSION_GROUPS.map((group) => (
                    <div key={group.name}>
                      {/* Category header */}
                      <div className="flex items-center gap-2 mb-3">
                        <span className="text-slate-400">{group.icon}</span>
                        <h4 className="text-xs font-semibold text-slate-400 uppercase tracking-wider">
                          {group.name} Permissions
                        </h4>
                      </div>
                      {/* Permission items */}
                      <div className="bg-slate-800/50 rounded-xl border border-slate-700 divide-y divide-slate-700/50">
                        {group.permissions.map((perm) => {
                          const meta = PERMISSION_META[perm]!;
                          const isEnabled = selectedRole.permissions[perm] === true;
                          const isAdminOn = perm !== 'administrator' && selectedRole.permissions.administrator === true;
                          // Administrator on @everyone would grant every member full access + break
                          // the BE admin mirror (which reads explicit role assignments). Disable the
                          // toggle for that specific combination; server-side validation also rejects.
                          const isAdminOnEveryone = perm === 'administrator' && selectedRole.isEveryone;
                          const locked = isAdminOn || isAdminOnEveryone;
                          return (
                            <div
                              key={perm}
                              className={`flex items-center justify-between gap-4 px-4 py-3.5 ${locked ? 'opacity-50 pointer-events-none' : ''}`}
                              title={isAdminOnEveryone ? 'Administrator cannot be granted to @everyone' : undefined}
                            >
                              <div className="min-w-0">
                                <div className="text-sm font-medium text-slate-200">
                                  {meta.label}
                                </div>
                                <p className="text-xs text-slate-500 mt-0.5 leading-relaxed">
                                  {meta.description}
                                </p>
                              </div>
                              <Toggle
                                checked={isAdminOn || isEnabled}
                                onChange={() => handleTogglePermission(selectedRole, perm)}
                              />
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {activeTab === 'members' && !selectedRole.isEveryone && (
                <div className="max-w-lg">
                  <label className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-3">
                    Members
                  </label>
                  {members.length === 0 ? (
                    <p className="text-sm text-slate-500">No members in this server</p>
                  ) : (
                    <div className="space-y-0.5 max-h-96 overflow-y-auto">
                      {members.map((m) => {
                        const isAssigned = (userRoleMap.get(m.user.id) || []).includes(selectedRole.id);
                        return (
                          <label
                            key={m.user.id}
                            className="flex items-center gap-3 px-3 py-2 hover:bg-slate-800 rounded-lg text-sm cursor-pointer transition-colors"
                          >
                            <input
                              type="checkbox"
                              checked={isAssigned}
                              onChange={() => handleAssignToggle(selectedRole.id, m.user.id, isAssigned)}
                              className="rounded bg-slate-700 border-slate-600 text-blue-500 focus:ring-blue-500"
                            />
                            <span className="text-slate-300">{m.user.name || m.user.email || 'Unknown'}</span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default RoleManagement;
