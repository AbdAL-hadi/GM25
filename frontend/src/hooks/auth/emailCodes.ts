import { useQuery } from "@tanstack/react-query";
import { useAuth } from "./queries";
import { readEmailChallenge } from "../../services/auth";

export function useEmailChallenge(id: string) {
  const auth = useAuth();
  return useQuery({
    queryKey: ["email-challenge", auth.epoch, id],
    queryFn: async ({ signal }) => readEmailChallenge(id, await auth.csrf(), signal),
    enabled: /^[a-f0-9]{64}$/.test(id) && !auth.pending,
    meta: { private: true },
    retry: false,
    staleTime: 0,
  });
}
