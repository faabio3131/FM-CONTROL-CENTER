import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
const mocks=vi.hoisted(()=>({run:vi.fn()}));
vi.mock("@/infrastructure/billing/atende-native-license-composition",()=>({atendeNativeLicenseService:{runWorker:mocks.run}}));
import {POST} from "@/app/api/internal/workers/atende-license-outbox/route";
const token="synthetic-worker-test-only-credential-000000000000000000";
const request=(authorization?:string,body?:string)=>new Request("https://command.example/api/internal/workers/atende-license-outbox",{method:"POST",headers:authorization?{Authorization:authorization}:{},...(body===undefined?{}:{body})});
beforeEach(()=>{vi.stubEnv("FMCC_ATENDEVENDEIA_LICENSE_WORKER_TOKEN",token);vi.stubEnv("FMCC_ATENDEVENDEIA_LICENSE_WORKER_ENABLED","false");vi.stubEnv("FMCC_ATENDEVENDEIA_LICENSE_ENABLED","true");mocks.run.mockResolvedValue({processed:0,results:[],jobs:[]});});
afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks();});
describe("C06 worker scheduled ingress",()=>{
 it("rejects disabled worker, wrong dedicated token and caller-selected inputs",async()=>{
  expect((await POST(request("Bearer "+token))).status).toBe(503);vi.stubEnv("FMCC_ATENDEVENDEIA_LICENSE_WORKER_ENABLED","true");
  for(const a of [undefined,"Bearer incorrect","Bearer "+token+"x"])expect((await POST(request(a))).status).toBe(401);
  expect((await POST(request("Bearer "+token,JSON.stringify({tenantId:"foreign",limit:100})))).status).toBe(400);
  expect(mocks.run).not.toHaveBeenCalled();
 });
 it("executes only the server-owned bounded scheduler and preserves uncertainty",async()=>{
  vi.stubEnv("FMCC_ATENDEVENDEIA_LICENSE_WORKER_ENABLED","true");
  const r=await POST(request("Bearer "+token));expect(r.status).toBe(200);expect(r.headers.get("cache-control")).toBe("no-store");expect(mocks.run).toHaveBeenCalledExactlyOnceWith();
  mocks.run.mockRejectedValueOnce(new Error("internal-secret-never-echo"));
  const fail=await POST(request("Bearer "+token));expect(fail.status).toBe(503);expect(await fail.text()).not.toContain("internal-secret-never-echo");expect(mocks.run).toHaveBeenCalledTimes(2);
 });
});
