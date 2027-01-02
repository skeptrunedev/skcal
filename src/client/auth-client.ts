import { createAuthClient } from "better-auth/react";
import { magicLinkClient, phoneNumberClient } from "better-auth/client/plugins";

// Same-origin client: the Worker serves Better Auth at /api/auth/* on this very
// host, so we leave baseURL to default to the current origin.
export const authClient = createAuthClient({
  plugins: [phoneNumberClient(), magicLinkClient()],
  // The app revalidates its own cached data on focus; don't also refetch the
  // session (and re-render the whole tree) every time the tab/window regains focus.
  sessionOptions: { refetchOnWindowFocus: false },
});

export const { signIn, signOut, useSession, getSession } = authClient;
