// Claude Code failures that only a new sign-in fixes (expired or revoked OAuth login).
const SIGN_IN_ERROR = /Failed to authenticate|reached its time limit and cannot be renewed|claude auth login|Not logged in|OAuth token (?:has )?expired|Please run \/login/i

export function isSignInError(text: string): boolean {
  return SIGN_IN_ERROR.test(text)
}
