import { limitedBody, reserve } from "@/lib/requestLimits";
import { hashPassword } from "@/lib/password";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { registrationSchema } from "@/lib/registration";

export async function POST(request: Request) {
  let body: unknown;

  try {
    body = await (await limitedBody(request, 8192)).json();
  } catch (error) {
    if (error instanceof NextResponse) return error;
    return NextResponse.json(
      { error: "Request body must be valid JSON." },
      { status: 400 },
    );
  }

  const parsed = registrationSchema.safeParse(body);

  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Please correct the highlighted fields.",
        fieldErrors: parsed.error.flatten().fieldErrors,
      },
      { status: 400 },
    );
  }

  const email = parsed.data.email.toLowerCase();
  const { password } = parsed.data;

  let release: (() => void) | undefined;
  try {
    release = reserve(["registration", 60, 6]);
    const passwordHash = await hashPassword(password);
    await prisma.user.createMany({ data: [{ email, passwordHash }], skipDuplicates: true });
    return NextResponse.json({ success: true }, { status: 201 });
  } catch (error: unknown) {
    if (error instanceof NextResponse) return error;
    console.error("Failed to register user", error);
    return NextResponse.json(
      { error: "Unable to create the account. Please try again." },
      { status: 500 },
    );
  } finally {
    release?.();
  }
}
