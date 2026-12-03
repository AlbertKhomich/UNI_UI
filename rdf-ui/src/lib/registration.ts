import { z } from "zod";

export const registrationSchema = z
  .object({
    email: z
      .string()
      .trim()
      .min(1, "Email is required.")
      .email("Enter a valid email address."),
    password: z
      .string()
      .min(8, "Password must be at least 8 characters.")
      .refine(value => new TextEncoder().encode(value).length <= 72, "Password must be at most 72 UTF-8 bytes."),
    confirmPassword: z.string().min(1, "Confirm your password."),
    terms: z
      .boolean()
      .refine((accepted) => accepted, "Please agree to the Terms of Use and acknowledge the Privacy Policy."),
  })
  .refine((values) => values.password === values.confirmPassword, {
    message: "The passwords do not match.",
    path: ["confirmPassword"],
  });

export type RegistrationFormValues = z.infer<typeof registrationSchema>;
