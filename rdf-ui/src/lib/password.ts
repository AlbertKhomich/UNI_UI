import { compare, hash, truncates } from "bcryptjs";

// Existing untagged hashes may belong to accounts created with longer Unicode passwords.
const strictBcrypt = "bcrypt-utf8:";
const dummyHash = "$2b$12$B.s73NSa2K4V5kMygQUkuO74RglZCv9n7dMHXPUrYQL97Y9Sdgeyi";

export async function hashPassword(password: string): Promise<string> {
  if (truncates(password)) throw new Error("Password exceeds 72 UTF-8 bytes.");
  return strictBcrypt + await hash(password, 12);
}

export async function matchesPassword(password: string, stored?: string): Promise<boolean> {
  const digest = stored ?? dummyHash;
  const strict = digest.startsWith(strictBcrypt);
  const matches = await compare(password, strict ? digest.slice(strictBcrypt.length) : digest);
  return Boolean(stored && matches && !(strict && truncates(password)));
}
