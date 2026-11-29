import prisma from "../../config/prisma.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const resolve = async (model, value) => !value ? null : uuid.test(String(value)) ? String(value) : (await model.findUnique({ where: { legacyMongoId: String(value) }, select: { id: true } }))?.id || null;
const legacy = row => row?.legacyMongoId || row?.id;
const orderShape = order => order ? ({ ...order, _id: legacy(order), orderId: order.orderCode, total: order.total / 100, riderId: order.rider?.legacyMongoId || order.riderId }) : null;
const ticketShape = row => row ? ({ ...row, _id: legacy(row), userId: row.user ? { ...row.user, _id: legacy(row.user) } : row.userId, order: orderShape(row.order), metadata: undefined }) : null;
const include = { user: { select: { id: true, legacyMongoId: true, firstname: true, lastname: true, fullName: true, email: true, phone: true } }, order: { include: { rider: { select: { legacyMongoId: true } } } } };
const ticketNumber = () => `SUP-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2,6).toUpperCase()}`;

export const supportRepository = {
  async resolveOrder(reference, userToken) { const userId = await resolve(prisma.user, userToken); if (!reference || !userId) return null; return prisma.order.findFirst({ where: { userId, OR: [{ orderCode: String(reference) }, ...(uuid.test(String(reference)) ? [{ id: String(reference) }] : [{ legacyMongoId: String(reference) }])] } }); },
  async create(data) { const userId = await resolve(prisma.user, data.userId); if (!userId) throw new Error("User not found"); const orderId = data.orderId ? await resolve(prisma.order, data.orderId) : null; const now = new Date(); const row = await prisma.supportTicket.create({ data: { ticketNumber: ticketNumber(), userId, orderId, subject: data.subject, message: data.message, category: data.category, priority: data.priority, status: "open", orderReference: data.orderReference || "", paymentReference: data.paymentReference || "", customerName: data.customerName || "", customerEmail: data.customerEmail || "", customerPhone: data.customerPhone || "", requestedResolution: data.requestedResolution || "", evidence: data.evidence || [], conversation: data.conversation || [], firstResponseDueAt: data.firstResponseDueAt, resolutionDueAt: data.resolutionDueAt, lastCustomerActivityAt: now, timeline: [{ action: "created", to: "open", note: "Customer opened a support ticket.", actorRole: "customer", actorId: String(data.userId), createdAt: now.toISOString() }] }, include }); return ticketShape(row); },
  async myList(userToken) { const userId = await resolve(prisma.user, userToken); if (!userId) return []; return (await prisma.supportTicket.findMany({ where: { userId }, include, orderBy: { createdAt: "desc" }, take: 30 })).map(ticketShape); },
  async get(id, userToken = null) { const resolved = await resolve(prisma.supportTicket, id); if (!resolved) return null; const userId = userToken ? await resolve(prisma.user, userToken) : null; const row = await prisma.supportTicket.findFirst({ where: { id: resolved, ...(userToken && { userId: userId || undefined }) }, include }); return ticketShape(row); },
  async adminList({ status, category, priority, search, page = 1, limit = 20 }) { await prisma.supportTicket.updateMany({ where: { status: { in: ["open", "pending"] }, resolutionDueAt: { lt: new Date() } }, data: { status: "escalated" } }); const where = { ...(status && status !== "all" && { status }), ...(category && category !== "all" && { category }), ...(priority && priority !== "all" && { priority }) }; if (search) where.OR = ["ticketNumber","subject","message","customerName","customerEmail","customerPhone","orderReference","paymentReference"].map(field => ({ [field]: { contains: String(search), mode: "insensitive" } })); const take = Math.min(Math.max(Number(limit)||20,1),100), skip=(Math.max(Number(page)||1,1)-1)*take; const [rows,total,all] = await Promise.all([prisma.supportTicket.findMany({where,include,orderBy:{createdAt:"desc"},take,skip}),prisma.supportTicket.count({where}),prisma.supportTicket.findMany({select:{status:true,category:true}})]); const count=(key,val)=>all.filter(x=>x[key]===val).length; return { tickets:rows.map(ticketShape), stats:{total:all.length,open:count("status","open"),pending:count("status","pending"),escalated:count("status","escalated"),resolved:count("status","resolved"),byCategory:all.reduce((a,x)=>(a[x.category||"other"]=(a[x.category||"other"]||0)+1,a),{})}, pagination:{total,page:Number(page)||1,limit:take,totalPages:Math.ceil(total/take)} }; },
  async adminUpdate(id, { status, priority, note, admin }) { const resolved=await resolve(prisma.supportTicket,id); if(!resolved)return null; return prisma.$transaction(async tx=>{const row=await tx.supportTicket.findUnique({where:{id:resolved}});if(!row)return null;const now=new Date(),timeline=Array.isArray(row.timeline)?row.timeline:[],notes=Array.isArray(row.adminNotes)?row.adminNotes:[];if(status&&status!==row.status)timeline.push({action:"status_changed",from:row.status,to:status,actorRole:"admin",actorId:String(admin?._id||""),createdAt:now.toISOString()});if(priority&&priority!==row.priority)timeline.push({action:"priority_changed",from:row.priority,to:priority,actorRole:"admin",actorId:String(admin?._id||""),createdAt:now.toISOString()});if(note){notes.push({note,adminId:String(admin?._id||""),adminName:admin?.name||admin?.email||"Admin",createdAt:now.toISOString()});timeline.push({action:"admin_note_added",note,actorRole:"admin",actorId:String(admin?._id||""),createdAt:now.toISOString()});}return ticketShape(await tx.supportTicket.update({where:{id:resolved},data:{...(status&&{status}),...(priority&&{priority}),adminNotes:notes,timeline,lastAdminActivityAt:now,...(status==="resolved"&&{resolvedAt:now}),...(status==="closed"&&{closedAt:now})},include}));}); },
  async addMessage(id, { role, ownerToken, body, senderName, attachments=[], admin }) { const resolved=await resolve(prisma.supportTicket,id);if(!resolved)return null;return prisma.$transaction(async tx=>{const row=await tx.supportTicket.findUnique({where:{id:resolved}});if(!row)return null;if(role==="customer"){const userId=await resolve(tx.user,ownerToken);if(!userId||row.userId!==userId)return null;}const now=new Date(),conversation=Array.isArray(row.conversation)?row.conversation:[];conversation.push({body,senderRole:role,senderId:String(ownerToken||admin?._id||""),senderName,attachments,createdAt:now.toISOString()});const data={conversation,...(role==="customer"?{lastCustomerActivityAt:now,...(["closed","resolved"].includes(row.status)?{status:"open",reopenedAt:now}:{})}:{assignedAdminId:row.assignedAdminId||(uuid.test(String(admin?._id||""))?String(admin._id):null),assignedAdminName:row.assignedAdminName||senderName,firstRespondedAt:row.firstRespondedAt||now,lastAdminActivityAt:now,...(row.status==="open"?{status:"pending"}:{})})};return ticketShape(await tx.supportTicket.update({where:{id:resolved},data,include}));}); },
  async assign(id, admin) { const resolved=await resolve(prisma.supportTicket,id);if(!resolved)return null;const adminId=await resolve(prisma.admin,admin?._id);return ticketShape(await prisma.supportTicket.update({where:{id:resolved},data:{assignedAdminId:adminId,assignedAdminName:admin?.name||admin?.email||"Support",lastAdminActivityAt:new Date()},include})); },
  async settleRefund({ ticketId, refundAmount, liabilities, reason, evidenceSummary, admin }) {
    const id=await resolve(prisma.supportTicket,ticketId);if(!id)throw new Error("Support ticket not found.");
    const amount=Math.round(Number(refundAmount||0)*100);
    const result=await prisma.$transaction(async tx=>{
      const existing=await tx.supportRefundSettlement.findUnique({where:{ticketId:id}});if(existing)return existing;
      const ticket=await tx.supportTicket.findUnique({where:{id}});if(!ticket?.orderId)throw new Error("This support ticket must be linked to an order before a refund can be approved.");
      const order=await tx.order.findUnique({where:{id:ticket.orderId},include:{vendorOrders:true}});if(!order||order.userId!==ticket.userId)throw new Error("Order ownership could not be verified.");if(order.paymentStatus!=="paid")throw new Error("Only paid orders can receive a wallet refund.");if(amount<=0||amount>order.total)throw new Error("Refund amount must be greater than zero and cannot exceed the order total.");
      // Enforce cumulative order-level refund cap across BOTH Refund and SupportRefundSettlement tables
      const [priorRefunds,priorSupportRefunds]=await Promise.all([
        tx.refund.aggregate({where:{orderId:order.id,status:{in:["pending","processing","completed"]}},_sum:{amount:true}}),
        tx.supportRefundSettlement.aggregate({where:{orderId:order.id},_sum:{refundAmount:true}}),
      ]);
      const alreadyRefundedKobo=Number(priorRefunds._sum.amount||0n)+Number(priorSupportRefunds._sum.refundAmount||0n);
      const remainingRefundableKobo=Math.max(0,Number(order.total||0)-alreadyRefundedKobo);
      if(amount>remainingRefundableKobo){throw new Error(`Refund exceeds remaining refundable balance (₦${(remainingRefundableKobo/100).toLocaleString()} remaining of ₦${(order.total/100).toLocaleString()}).`);}
      const liabilityKobo=liabilities.map(x=>({...x,amountKobo:Math.round(Number(x.amount||0)*100)}));if(liabilityKobo.reduce((s,x)=>s+x.amountKobo,0)!==amount)throw new Error("Liability split must equal the customer refund amount.");
      const adminWallet=await tx.wallet.findFirst({where:{ownerModel:"Admin"},orderBy:{createdAt:"asc"}});if(!adminWallet)throw new Error("Platform wallet not found.");
      const customerWallet=await tx.wallet.upsert({where:{ownerId_ownerModel:{ownerId:order.userId,ownerModel:"User"}},create:{ownerId:order.userId,ownerModel:"User"},update:{}});
      const settled=[];
      let recoveredFromPartnerWalletsKobo=0;
      for(const input of liabilityKobo){
        if(input.amountKobo<=0)continue;
        let partyId=null,recoverySource="platform",recovered=0;
        if(input.party==="vendor"){
          partyId=await resolve(tx.vendor,input.partyId)||order.vendorOrders[0]?.restaurantId;
          if(!partyId)throw new Error("Vendor liability requires an order restaurant.");
          const vo=order.vendorOrders.find(v=>v.restaurantId===partyId)||order.vendorOrders[0];
          const fromEscrow=vo&&!vo.escrowReleased?Math.min(input.amountKobo,vo.escrowAmount):0;
          if(fromEscrow){await tx.vendorOrder.update({where:{id:vo.id},data:{escrowAmount:{decrement:fromEscrow}}});recovered+=fromEscrow;recoverySource="escrow";}
          const remaining=input.amountKobo-recovered;
          if(remaining){
            const w=await tx.wallet.upsert({where:{ownerId_ownerModel:{ownerId:partyId,ownerModel:"Vendor"}},create:{ownerId:partyId,ownerModel:"Vendor",balance:-remaining},update:{balance:{decrement:remaining}}});
            await tx.walletTransaction.create({data:{walletId:w.id,type:"debit",amount:remaining,transactionType:"manual_debit",orderId:order.id,reference:ticket.ticketNumber,idempotencyKey:`support_refund_vendor_debit:${id}:${partyId}`,description:`Support refund liability for order ${order.orderCode}`}});
            recovered+=remaining;recoveredFromPartnerWalletsKobo+=remaining;recoverySource="wallet";
          }
        }else if(input.party==="rider"){
          partyId=await resolve(tx.rider,input.partyId)||order.riderId;
          if(!partyId)throw new Error("Rider liability requires an assigned rider.");
          const w=await tx.wallet.upsert({where:{ownerId_ownerModel:{ownerId:partyId,ownerModel:"Rider"}},create:{ownerId:partyId,ownerModel:"Rider",balance:-input.amountKobo},update:{balance:{decrement:input.amountKobo}}});
          await tx.walletTransaction.create({data:{walletId:w.id,type:"debit",amount:input.amountKobo,transactionType:"manual_debit",orderId:order.id,reference:ticket.ticketNumber,idempotencyKey:`support_refund_rider_debit:${id}:${partyId}`,description:`Support refund liability for order ${order.orderCode}`}});
          recovered=input.amountKobo;recoveredFromPartnerWalletsKobo+=input.amountKobo;recoverySource="wallet";
        }
        settled.push({party:input.party,partyId,amount:input.amountKobo/100,recoverySource,recoveredAmount:recovered/100,outstandingAmount:0});
      }
      // Only debit adminWallet for the portion NOT already recovered from vendor/rider wallets (prevents double-debit)
      const adminNetDebitKobo=Math.max(0,amount-recoveredFromPartnerWalletsKobo);
      if(adminNetDebitKobo>0){
        await tx.wallet.update({where:{id:adminWallet.id},data:{balance:{decrement:adminNetDebitKobo}}});
        await tx.walletTransaction.create({data:{walletId:adminWallet.id,type:"debit",amount:adminNetDebitKobo,transactionType:"refund",orderId:order.id,reference:ticket.ticketNumber,idempotencyKey:`support_refund_admin_debit:${id}`,description:`Customer wallet refund for support ticket ${ticket.ticketNumber}`}});
      }
      await tx.wallet.update({where:{id:customerWallet.id},data:{balance:{increment:amount}}});
      await tx.walletTransaction.create({data:{walletId:customerWallet.id,type:"credit",amount,transactionType:"refund",orderId:order.id,reference:ticket.ticketNumber,idempotencyKey:`support_refund_user_credit:${id}`,description:`Support refund for order ${order.orderCode}`}});
      if(alreadyRefundedKobo+amount>=Number(order.total||0)){
        await tx.order.update({where:{id:order.id},data:{paymentStatus:"refunded"}});
        if(order.paymentReference){await tx.paymentAttempt.updateMany({where:{reference:order.paymentReference},data:{status:"refunded",recoveryState:"refunded",refundedAt:new Date()}});}
      } else if(order.paymentReference){
        await tx.paymentAttempt.updateMany({where:{reference:order.paymentReference},data:{status:"partially_refunded",refundedAt:new Date()}});
      }
      const adminId=await resolve(tx.admin,admin?._id);const timeline=Array.isArray(ticket.timeline)?ticket.timeline:[];timeline.push({action:"wallet_refund_approved",to:"resolved",note:`Wallet refund approved: ₦${amount/100}`,actorRole:"admin",actorId:String(admin?._id||""),createdAt:new Date().toISOString()});await tx.supportTicket.update({where:{id},data:{status:"resolved",resolvedAt:new Date(),timeline}});
      await tx.activityLog.create({data:{actorId:adminId||null,actorModel:"Admin",action:"SUPPORT_WALLET_REFUND_APPROVED",targetId:order.id,targetModel:"Order",metadata:{ticketId:id,ticketNumber:ticket.ticketNumber,orderCode:order.orderCode,refundAmountKobo:amount,adminNetDebitKobo,recoveredFromPartnerWalletsKobo,liabilities:settled}}});
      return tx.supportRefundSettlement.create({data:{ticketId:id,orderId:order.id,customerId:order.userId,refundAmount:BigInt(amount),decision:settled.length>1?"shared":settled[0]?.party||"platform",liabilities:settled,reason,evidenceSummary,approvedBy:adminId,approvedByName:admin?.name||admin?.email||"Admin"}});
    },{isolationLevel:"Serializable"});
    return {...result,_id:legacy(result),refundAmount:Number(result.refundAmount)/100};
  },
};
