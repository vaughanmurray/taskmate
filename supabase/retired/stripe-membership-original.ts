// Retired 24 December 2026. Copy of the old $79 checkout, kept for reference. Not deployed or used.
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      };

      Deno.serve(async (req) => {
        if (req.method === "OPTIONS") {
            return new Response("ok", { headers: corsHeaders });
              }

                try {
                    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
                        const supabaseUrl = Deno.env.get("SUPABASE_URL");
                            const supabaseKey = Deno.env.get("SUPABASE_ANON_KEY");

                                if (!stripeKey || !supabaseUrl || !supabaseKey) {
                                      throw new Error("Missing server configuration");
                                          }

                                              const authHeader = req.headers.get("Authorization");
                                                  if (!authHeader) {
                                                        return new Response("Please sign in", { status: 401 });
                                                            }

                                                                const supabase = createClient(supabaseUrl, supabaseKey, {
                                                                      global: { headers: { Authorization: authHeader } },
                                                                          });

                                                                              const { data: { user }, error } = await supabase.auth.getUser();

                                                                                  if (error || !user) {
                                                                                        return new Response("Unauthorised", { status: 401 });
                                                                                            }

                                                                                                const origin = req.headers.get("origin");
                                                                                                    if (!origin) {
                                                                                                          return new Response("Missing website origin", { status: 400 });
                                                                                                              }

                                                                                                                  const params = new URLSearchParams();

                                                                                                                      params.append("mode", "subscription");
                                                                                                                          params.append("line_items[0][price_data][currency]", "aud");
                                                                                                                              params.append("line_items[0][price_data][unit_amount]", "7900");
                                                                                                                                  params.append("line_items[0][price_data][recurring][interval]", "month");
                                                                                                                                      params.append("line_items[0][price_data][product_data][name]", "TaskMate Membership");
                                                                                                                                          params.append("line_items[0][quantity]", "1");
                                                                                                                                              params.append("customer_email", user.email ?? "");
                                                                                                                                                  params.append("client_reference_id", user.id);
                                                                                                                                                      params.append("metadata[user_id]", user.id);
                                                                                                                                                          params.append("subscription_data[metadata][user_id]", user.id);
                                                                                                                                                              params.append("success_url", `${origin}/?membership=success`);
                                                                                                                                                                  params.append("cancel_url", `${origin}/?membership=cancelled`);

                                                                                                                                                                      const stripeResponse = await fetch(
                                                                                                                                                                            "https://api.stripe.com/v1/checkout/sessions",
                                                                                                                                                                                  {
                                                                                                                                                                                          method: "POST",
                                                                                                                                                                                                  headers: {
                                                                                                                                                                                                            Authorization: `Bearer ${stripeKey}`,
                                                                                                                                                                                                                      "Content-Type": "application/x-www-form-urlencoded",
                                                                                                                                                                                                                              },
                                                                                                                                                                                                                                      body: params,
                                                                                                                                                                                                                                            }
                                                                                                                                                                                                                                                );

                                                                                                                                                                                                                                                    const session = await stripeResponse.json();

                                                                                                                                                                                                                                                        if (!stripeResponse.ok) {
                                                                                                                                                                                                                                                              throw new Error(session.error?.message ?? "Stripe payment setup failed");
                                                                                                                                                                                                                                                                  }

                                                                                                                                                                                                                                                                      return new Response(
                                                                                                                                                                                                                                                                            JSON.stringify({ url: session.url }),
                                                                                                                                                                                                                                                                                  {
                                                                                                                                                                                                                                                                                          headers: {
                                                                                                                                                                                                                                                                                                    ...corsHeaders,
                                                                                                                                                                                                                                                                                                              "Content-Type": "application/json",
                                                                                                                                                                                                                                                                                                                      },
                                                                                                                                                                                                                                                                                                                            }
                                                                                                                                                                                                                                                                                                                                );
                                                                                                                                                                                                                                                                                                                                  } catch (err) {
                                                                                                                                                                                                                                                                                                                                      return new Response(
                                                                                                                                                                                                                                                                                                                                            JSON.stringify({ error: err.message }),
                                                                                                                                                                                                                                                                                                                                                  {
                                                                                                                                                                                                                                                                                                                                                          status: 400,
                                                                                                                                                                                                                                                                                                                                                                  headers: {
                                                                                                                                                                                                                                                                                                                                                                            ...corsHeaders,
                                                                                                                                                                                                                                                                                                                                                                                      "Content-Type": "application/json",
                                                                                                                                                                                                                                                                                                                                                                                              },
                                                                                                                                                                                                                                                                                                                                                                                                    }
                                                                                                                                                                                                                                                                                                                                                                                                        );
                                                                                                                                                                                                                                                                                                                                                                                                          }
                                                                                                                                                                                                                                                                                                                                                                                                          });
