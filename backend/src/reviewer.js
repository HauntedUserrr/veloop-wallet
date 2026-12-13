const permissions = {
  observer: ['read'],
  reviewer: ['read', 'review', 'audit'],
  admin: ['read', 'review', 'audit', 'adjust'],
};

export function reviewerAccount(value) {
  const account = typeof value === 'string' ? { code: value, role: 'admin' } : value;
  if (!account || typeof account !== 'object' || Array.isArray(account) ||
      Object.keys(account).some(key => !['code', 'role', 'walletIds'].includes(key)) ||
      typeof account.code !== 'string' || !/^\S{32,256}$/.test(account.code) ||
      !Object.hasOwn(permissions, account.role) ||
      (account.walletIds !== undefined && (!Array.isArray(account.walletIds) ||
        account.walletIds.some(id => typeof id !== 'string' || !/^[0-9a-f]{24}$/i.test(id))))) {
    throw new Error('Invalid reviewer account configuration.');
  }
  return { code: account.code, permissions: permissions[account.role],
    walletIds: account.walletIds?.map(id => id.toLowerCase()),
  };
}
