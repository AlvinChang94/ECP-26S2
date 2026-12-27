import { APP_NAME } from "@/domain/organization";
import { getDeps } from "@/services/deps";

export default async function SignInPage({ searchParams }: PageProps<"/sign-in">) {
  const { auth } = await getDeps();
  const { denied } = await searchParams;
  return (
    <main className="centered-page staff-login">
      <div className="staff-mark" aria-hidden="true">S</div>
      <h1>{APP_NAME}</h1>
      <p className="subtitle">Sign in with your staff account and authenticator app.</p>
      {denied && <p role="alert" className="notice notice-error">Sign-in failed. Try again or ask your administrator to check your staff access.</p>}
      {auth ? <a href="/auth/login" className="btn">Sign in with Amazon Cognito</a>
        : <p role="alert" className="notice notice-error">Staff sign-in is unavailable. Ask your administrator to configure Cognito.</p>}
    </main>
  );
}
