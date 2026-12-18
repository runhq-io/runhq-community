/**
 * Avatar - Circle avatar with first letter and unique color.
 *
 * When imageUrl is provided, renders the image instead. On image load
 * error, falls back to the colored initial.
 */

import React, { useState } from 'react';
import { User } from 'lucide-react';
import { avatarFamily, avatarInitial, type AvatarFamily } from '@runhq/ui';

/**
 * The family → class map. Literal class names, so Tailwind's scanner keeps
 * them; which family a name gets is the shared rule (`avatarFamily`), so the
 * app draws the same person in the same colour.
 */
const AVATAR_CLASS: Record<AvatarFamily, string> = {
  red: 'bg-red-500',
  orange: 'bg-orange-500',
  amber: 'bg-amber-500',
  yellow: 'bg-yellow-500',
  lime: 'bg-lime-500',
  green: 'bg-green-500',
  emerald: 'bg-emerald-500',
  teal: 'bg-teal-500',
  cyan: 'bg-cyan-500',
  sky: 'bg-sky-500',
  blue: 'bg-blue-500',
  indigo: 'bg-indigo-500',
  violet: 'bg-violet-500',
  purple: 'bg-purple-500',
  fuchsia: 'bg-fuchsia-500',
  pink: 'bg-pink-500',
  rose: 'bg-rose-500',
};

export function getAvatarColor(name: string): string {
  return AVATAR_CLASS[avatarFamily(name)];
}

export function getInitial(name: string): string {
  return avatarInitial(name);
}

export type AvatarSize = 'xs' | 'sm' | 'md' | 'lg';

const sizeClasses: Record<AvatarSize, string> = {
  xs: 'w-4 h-4 text-[8px]',
  sm: 'w-6 h-6 text-xs',
  md: 'w-8 h-8 text-sm',
  lg: 'w-10 h-10 text-base',
};

export interface AvatarProps {
  name: string;
  size?: AvatarSize;
  className?: string;
  imageUrl?: string | null;
}

export const Avatar: React.FC<AvatarProps> = ({ name, size = 'md', className = '', imageUrl }) => {
  const [imageFailed, setImageFailed] = useState(false);
  const sizeClass = sizeClasses[size];

  if (imageUrl && !imageFailed) {
    return (
      <img
        src={imageUrl}
        alt={name}
        title={name}
        onError={() => setImageFailed(true)}
        className={`${sizeClass} rounded-full object-cover shrink-0 ${className}`}
      />
    );
  }

  const colorClass = getAvatarColor(name);
  const initial = getInitial(name);
  return (
    <div
      className={`${colorClass} ${sizeClass} rounded-full flex items-center justify-center text-white font-semibold shrink-0 ${className}`}
      title={name}
    >
      {initial}
    </div>
  );
};

export interface GuestAvatarProps {
  size?: AvatarSize;
  className?: string;
}

export const GuestAvatar: React.FC<GuestAvatarProps> = ({ size = 'md', className = '' }) => {
  const sizeClass = sizeClasses[size];
  return (
    <div
      className={`${sizeClass} rounded-full bg-slate-700 flex items-center justify-center shrink-0 ${className}`}
      title="Non-member"
    >
      <User className="w-[60%] h-[60%] text-slate-400" />
    </div>
  );
};

export interface AvatarStackProps {
  users: { userId: string; userName: string }[];
  max?: number;
}

export const AvatarStack: React.FC<AvatarStackProps> = ({ users, max = 3 }) => {
  if (users.length === 0) return null;
  const visible = users.slice(0, max);
  const overflow = users.length - max;
  return (
    <div className="flex items-center shrink-0">
      {visible.map((user, i) => (
        <Avatar
          key={user.userId}
          name={user.userName}
          size="xs"
          className={`${i > 0 ? '-ml-2' : ''} ring-1 ring-slate-900`}
        />
      ))}
      {overflow > 0 && (
        <span className="text-[9px] text-slate-400 ml-0.5">+{overflow}</span>
      )}
    </div>
  );
};

export default Avatar;
