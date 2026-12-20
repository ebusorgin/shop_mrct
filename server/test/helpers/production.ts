import assert from 'node:assert/strict';
import type { accountingFixture } from './accounting';

// Только публичные операции офиса. Упрощает подготовку состояний для отчётов и Chrome.
export function productionScenario(f:ReturnType<typeof accountingFixture>) {
  let serial=0;
  const read = async (req:Promise<Response>) => {
    const res=await req;
    const value=await res.json();
    assert.equal(res.status,200,JSON.stringify(value).slice(0,280));
    return value;
  };
  const call=(id:number,route:string,fields:object)=>read(f.api('office','production/'+route,
    {orderId:id,...fields,key:'scenario-'+(++serial)}));
  const order=(id:number)=>read(f.api('office','production/order?orderId='+id));
  const confirm=async(id:number)=>call(id,'confirm',{version:(await order(id)).version});
  const produce=async(id:number,skuId:number,fields:object={})=>{
    const input={skuId,planned:2,output:2,expiresOn:f.later,...fields};
    const {version}=await call(id,'preview',input);
    const {batchId}=await call(id,'produce',{...input,version});
    return Number(batchId);
  };
  const ship=async(id:number,batchId:number,qty:number)=>{
    const {id:allocationId}=await call(id,'allocate',{action:'reserve',batchId,qty});
    for (const action of ['pick','load']) await call(id,'allocate',{allocationId,action});
    return call(id,'ship',{version:(await order(id)).cargoVersion});
  };
  return {read,confirm,produce,ship};
}
