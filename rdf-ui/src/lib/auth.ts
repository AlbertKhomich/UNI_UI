import { reserve } from "@/lib/requestLimits";
import { matchesPassword } from "@/lib/password";
import type { NextAuthOptions } from "next-auth";
import CredentialsProvider from "next-auth/providers/credentials";
import { prisma } from "@/lib/prisma";
import { signInSchema } from "@/lib/signIn";

export async function authorizeCredentials(credentials: unknown) {
  const parsed = signInSchema.safeParse(credentials);

  if (!parsed.success) {
    return null;
  }

  const email = parsed.data.email.toLowerCase();
  let release: () => void;
  try {
    release = reserve(["login", 120, 8], [`login:${email}`, 15, 3]);
  } catch (error) {
    if (error instanceof Response && error.status === 429) return null;
    throw error;
  }
  try {
    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, passwordHash: true },
    });

    if (!(await matchesPassword(parsed.data.password, user?.passwordHash)) || !user) {
      return null;
    }

    return { id: user.id, email: user.email };
  } finally {
    release();
  }
}

export const authOptions: NextAuthOptions = {
  pages: {
    signIn: "/login",
  },
  providers: [
    CredentialsProvider({
      name: "Email and password",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      authorize: authorizeCredentials,
    }),
  ],
  session: {
    strategy: "jwt",
  },
  secret: process.env.NEXTAUTH_SECRET,
};
