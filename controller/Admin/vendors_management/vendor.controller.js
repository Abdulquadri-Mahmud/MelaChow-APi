// controllers/admin.controller.js
import { sendVendorApprovalEmail } from "../../../config/Admin/vendor_mailer/sendVendorApprovalEmail.js";
import { sendVendorReactivationEmail } from "../../../config/Admin/vendor_mailer/sendVendorReactivationEmail.js";
import { sendVendorRejectionEmail } from "../../../config/Admin/vendor_mailer/sendVendorRejectionEmail.js";
import { sendVendorSuspensionEmail } from "../../../config/Admin/vendor_mailer/sendVendorSuspensionEmail.js";
import Food from "../../../model/vendor/food.model.js";
import vendorModel from "../../../model/vendor/vendor.model.js";
import MenuItem from "../../../model/menu/MenuItem.js";
import ComboItem from "../../../model/menu/ComboItem.js";
import { resolveVendorLocation } from "../../../services/locationService.js";
import { fetchBankList, resolveBankAccount, createTransferRecipient } from "../../../services/bank.service.js";
import ActivityLog from "../../../model/ActivityLog.js";
import { getVendorOpenStatus } from "../../../utils/vendorOpenStatus.js";
import VendorOrder from "../../../model/vendor/VendorOrder.js";
import Withdrawal from "../../../model/wallet/Withdrawal.model.js";
import Order from "../../../model/order/Order.js";
import { sendMail } from "../../../config/mailer.js";
import { wrapLayout } from "../../../services/emailTemplate.service.js";
import { generateOTP, generateResetToken } from "../../../utils/jwt.js";
import { setVendorApprovalMirror } from "../../../services/postgres/vendorIdentity.repository.js";
import { usePostgresAdminWrites } from "../../../services/postgres/compat.js";
import { adminMutationRepository } from "../../../services/postgres/adminMutation.repository.js";
import { adminDirectoryRepository } from "../../../services/postgres/adminDirectory.repository.js";
import { payoutRepository } from "../../../services/postgres/payout.repository.js";
import prisma from "../../../config/prisma.js";

const stripRecipientCode = (value) => {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stripRecipientCode);

  const plain = typeof value.toObject === "function" ? value.toObject() : { ...value };
  if (plain.payoutDetails && typeof plain.payoutDetails === "object") {
    const { recipientCode, bankCode, ...safePayoutDetails } = plain.payoutDetails;
    plain.payoutDetails = safePayoutDetails;
  }
  return plain;
};


/**
 * APPROVE A VENDOR
 * --------------------------------
 * Admin marks vendor as verified and notifies via email
 * Also handles location resolution for vendors with pending locations
 * 
 * Body params (optional):
 * - state: State name to assign (if location pending)
 * - city: City name to assign (if location pending)
 * - createLocation: Boolean - whether to create state/city if they don't exist
 */
export const approveVendor = async (req, res) => {
  try {
    const { vendorId } = req.query;
    const { state, city, createLocation = false } = req.body;
    if(usePostgresAdminWrites()){
      let vendor=await adminMutationRepository.getVendor(vendorId);if(!vendor)return res.status(404).json({success:false,message:"Vendor not found"});
      if(vendor.pickupLatitude==null||vendor.pickupLongitude==null)return res.status(400).json({success:false,message:"Confirm this restaurant's Google pickup address in Delivery & Location Control before approval."});
      if(vendor.locationStatus==="pending_review"){
        const stateName=state||vendor.requestedState||vendor.address?.state||"",cityName=city||vendor.requestedCity||vendor.address?.city||"";const address={...(vendor.address||{}),state:stateName,city:cityName};const changed=await adminMutationRepository.mutateVendor({vendorToken:vendorId,adminToken:req.admin._id,action:"pending_update",data:{stateId:null,cityId:null,locationStatus:"approved",requestedState:"",requestedCity:"",address}});vendor=changed.vendor;
      }
      const result=await adminMutationRepository.mutateVendor({vendorToken:vendorId,adminToken:req.admin._id,action:"approve"});if(result.error){const messages={not_found:"Vendor not found",email_unverified:"Cannot approve this vendor until their email is verified.",password_missing:"Cannot approve this vendor until they finish setting a password."};return res.status(result.error==="not_found"?404:400).json({success:false,message:messages[result.error]});}sendVendorApprovalEmail(result.vendor).catch(()=>{});return res.status(200).json({success:true,message:"Vendor approved successfully and notified via email",vendor:stripRecipientCode(result.vendor)});
    }

    const vendor = await vendorModel.findById(vendorId).select("+payoutDetails +password");
    if (!vendor) return res.status(404).json({ success: false, message: "Vendor not found" });

    if (!vendor.verified) {
      return res.status(400).json({ success: false, message: "Cannot approve this vendor until their email is verified." });
    }

    if (!vendor.password) {
      return res.status(400).json({ success: false, message: "Cannot approve this vendor until they finish setting a password." });
    }

    // ========================================
    // HANDLE LOCATION RESOLUTION (NEW)
    // ========================================
    if (vendor.locationStatus === "pending_review") {
      // Use provided state/city or fall back to vendor's requested values
      const stateName = state || vendor.requestedState;
      const cityName = city || vendor.requestedCity;

      if (!stateName || !cityName) {
        return res.status(400).json({
          success: false,
          message: "Vendor has pending location. Please provide state and city to approve.",
          requestedState: vendor.requestedState,
          requestedCity: vendor.requestedCity,
        });
      }

      try {
        // Resolve location (create if admin allows)
        const locationData = await resolveVendorLocation(
          stateName,
          cityName,
          createLocation
        );

        // Update vendor with resolved location
        vendor.stateId = locationData.stateId;
        vendor.cityId = locationData.cityId;
        vendor.locationStatus = "approved";
        vendor.requestedState = "";
        vendor.requestedCity = "";

        // Update legacy string fields for backward compatibility
        vendor.address.state = stateName;
        vendor.address.city = cityName;
      } catch (error) {
        return res.status(400).json({
          success: false,
          message: `Location resolution failed: ${error.message}`,
          hint: "Set createLocation=true to create new state/city if they don't exist",
        });
      }
    }

    // ========================================
    // APPROVE VENDOR
    // ========================================
    console.log("✅ [Approval Workflow] About to save vendor...");
    vendor.isApproved = true;
    // Approval authorizes the account; publishing remains the vendor's choice.
    vendor.isLive = false;
    vendor.publishedAt = null;
    await vendor.save();
    await setVendorApprovalMirror(vendor, true);
    console.log("✅ [Approval Workflow] Vendor saved - firing background notification...");

    // Send approval email (Non-blocking)
    sendVendorApprovalEmail(vendor).catch((emailError) => {
      console.error("Approval email failed (non-blocking):", emailError.message);
    });
    console.log("✅ [Approval Workflow] Background task triggered - sending response.");

    // Log action
    await ActivityLog.create({
      adminId: req.admin._id,
      action: "APPROVE_VENDOR",
      targetType: "Vendor",
      targetId: vendor._id,
      details: `Approved vendor: ${vendor.storeName}`,
    });

    res.status(200).json({
      success: true,
      message: "Vendor approved successfully and notified via email",
      vendor: stripRecipientCode(vendor),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error approving vendor",
      error: error.message,
    });
  }
};

/**
 * Update details on a vendor that is still pending approval.
 * This lets admins correct state/city after reviewing a typed location request.
 */
export const updatePendingVendor = async (req, res) => {
  try {
    const { vendorId } = req.query;
    const { state, city, street, postalCode, createLocation = false } = req.body;

    if(usePostgresAdminWrites()){
      const vendor=await adminMutationRepository.getVendor(vendorId);if(!vendor)return res.status(404).json({success:false,message:"Vendor not found"});if(vendor.isApproved)return res.status(400).json({success:false,message:"Approved vendors cannot be updated from pending review"});
      const stateName=typeof state==="string"?state.trim():"",cityName=typeof city==="string"?city.trim():"";const data={},address={...(vendor.address||{})};
      if(stateName||cityName){if(!stateName||!cityName)return res.status(400).json({success:false,message:"Both state and city are required when updating location"});Object.assign(data,{stateId:null,cityId:null,locationStatus:vendor.pickupLatitude!=null&&vendor.pickupLongitude!=null?"approved":"pending_review",requestedState:stateName,requestedCity:cityName});Object.assign(address,{state:stateName,city:cityName});}
      if(typeof street==="string")address.street=street.trim();if(typeof postalCode==="string")address.postalCode=postalCode.trim();data.address=address;
      const result=await adminMutationRepository.mutateVendor({vendorToken:vendorId,adminToken:req.admin._id,action:"pending_update",data});if(result.error)return res.status(result.error==="already_approved"?400:404).json({success:false,message:result.error==="already_approved"?"Approved vendors cannot be updated from pending review":"Vendor not found"});return res.status(200).json({success:true,message:"Pending vendor details updated",vendor:stripRecipientCode(result.vendor)});
    }

    const vendor = await vendorModel.findById(vendorId).select("+payoutDetails +password");
    if (!vendor) return res.status(404).json({ success: false, message: "Vendor not found" });
    if (vendor.isApproved) {
      return res.status(400).json({ success: false, message: "Approved vendors cannot be updated from pending review" });
    }

    const stateName = typeof state === "string" ? state.trim() : "";
    const cityName = typeof city === "string" ? city.trim() : "";

    if (stateName || cityName) {
      if (!stateName || !cityName) {
        return res.status(400).json({ success: false, message: "Both state and city are required when updating location" });
      }

      try {
        const locationData = await resolveVendorLocation(stateName, cityName, createLocation);
        vendor.stateId = locationData.stateId;
        vendor.cityId = locationData.cityId;
        vendor.locationStatus = "approved";
        vendor.requestedState = "";
        vendor.requestedCity = "";
      } catch (error) {
        vendor.stateId = null;
        vendor.cityId = null;
        vendor.locationStatus = "pending_review";
        vendor.requestedState = stateName;
        vendor.requestedCity = cityName;
      }

      vendor.address.state = stateName;
      vendor.address.city = cityName;
    }

    if (typeof street === "string") vendor.address.street = street.trim();
    if (typeof postalCode === "string") vendor.address.postalCode = postalCode.trim();

    await vendor.save();

    await ActivityLog.create({
      adminId: req.admin._id,
      action: "UPDATE_PENDING_VENDOR",
      targetType: "Vendor",
      targetId: vendor._id,
      details: `Updated pending vendor details: ${vendor.storeName}`,
    });

    return res.status(200).json({
      success: true,
      message: "Pending vendor details updated",
      vendor: stripRecipientCode(vendor),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error updating pending vendor",
      error: error.message,
    });
  }
};

/**
 * GET /api/admin/banks
 * Returns sanitized Paystack bank directory (name + slug only — bank codes stay server-side).
 */
export const getAdminPaystackBanks = async (_req, res) => {
  try {
    const banks = await fetchBankList();
    const sanitized = (banks || [])
      .filter((b) => b?.name && b?.code)
      .map((b) => ({
        name: b.name,
        slug: b.slug || b.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return res.status(200).json({ success: true, data: sanitized, banks: sanitized });
  } catch (error) {
    return res.status(502).json({
      success: false,
      message: error.response?.data?.message || "Failed to fetch banks from Paystack",
    });
  }
};

/**
 * GET /api/admin/banks/resolve?bankName=...&accountNumber=...
 * Resolves Paystack bank code server-side by bankName and verifies account holder name.
 */
export const resolveAdminBankAccount = async (req, res) => {
  try {
    const bankName = String(req.query.bankName || "").trim();
    const accountNumber = String(req.query.accountNumber || "").replace(/\D/g, "");
    if (!bankName || accountNumber.length !== 10) {
      return res.status(400).json({
        success: false,
        message: "Select a bank and enter a valid 10-digit account number",
      });
    }

    const banks = await fetchBankList();
    const matchedBank = (banks || []).find(
      (b) => String(b?.name || "").trim().toLowerCase() === bankName.toLowerCase()
    );
    if (!matchedBank?.code) {
      return res.status(400).json({
        success: false,
        message: "Selected bank could not be matched with Paystack directory",
      });
    }

    const accountName = await resolveBankAccount(accountNumber, String(matchedBank.code).trim());
    if (!accountName) {
      return res.status(502).json({
        success: false,
        message: "Paystack could not resolve this account. Please verify the bank and number.",
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        bankName: matchedBank.name,
        accountNumber,
        accountName,
      },
    });
  } catch (error) {
    return res.status(502).json({
      success: false,
      message: error.response?.data?.message || error.message || "Could not verify account with Paystack",
    });
  }
};

export const updateVendorPayoutDetails = async (req, res) => {
  try {
    const { vendorId } = req.query;
    const { bankName, accountNumber } = req.body || {};

    if (!vendorId) {
      return res.status(400).json({ success: false, message: "vendorId is required" });
    }

    const normalizedAccountNumber = String(accountNumber || "").replace(/\D/g, "");
    const cleanBankName = String(bankName || "").trim();
    if (!cleanBankName || normalizedAccountNumber.length !== 10) {
      return res.status(400).json({
        success: false,
        message: "A valid bank selection and 10-digit account number are required",
      });
    }

    // Resolve bank code strictly on the server from Paystack's official directory — never accept bankCode from frontend
    const banks = await fetchBankList();
    const matchedBank = (banks || []).find(
      (b) => String(b?.name || "").trim().toLowerCase() === cleanBankName.toLowerCase()
    );
    if (!matchedBank?.code) {
      return res.status(400).json({
        success: false,
        message: "Could not verify the selected bank with Paystack. Please choose a bank from the list.",
      });
    }
    const resolvedBankName = matchedBank.name;
    const normalizedBankCode = String(matchedBank.code).trim();

    const resolvedName = await resolveBankAccount(normalizedAccountNumber, normalizedBankCode);
    if (!resolvedName) {
      return res.status(502).json({
        success: false,
        message: "Paystack could not resolve the target bank account",
      });
    }

    const recipientCode = await createTransferRecipient({
      name: resolvedName,
      account_number: normalizedAccountNumber,
      bank_code: normalizedBankCode,
    });

    const nextPayoutDetails = {
      bankName: resolvedBankName,
      bankCode: normalizedBankCode,
      accountName: resolvedName,
      accountNumber: normalizedAccountNumber,
      recipientCode,
      payoutMethod: "paystack",
      payoutEnabled: true,
    };

    if (usePostgresAdminWrites()) {
      const pgVendor = await resolveVendorRowForAdmin(vendorId);
      if (!pgVendor || pgVendor.deletedAt) {
        return res.status(404).json({ success: false, message: "Vendor not found" });
      }
      await prisma.vendor.update({
        where: { id: pgVendor.id },
        data: { payoutDetails: nextPayoutDetails },
      });
      await prisma.activityLog.create({
        data: {
          actorId: uuidRegex.test(String(req.admin?._id || "")) ? String(req.admin._id) : null,
          actorModel: "Admin",
          action: "UPDATE_VENDOR_PAYOUT_DETAILS",
          targetId: pgVendor.id,
          targetModel: "Vendor",
          metadata: {
            storeName: pgVendor.storeName,
            bankName: resolvedBankName,
            accountName: resolvedName,
            accountNumberLast4: normalizedAccountNumber.slice(-4),
          },
        },
      }).catch(() => {});

      const freshVendor = await adminDirectoryRepository.getVendor(pgVendor.id);
      return res.status(200).json({
        success: true,
        message: `Payout bank updated to ${resolvedBankName} (${resolvedName})`,
        vendor: {
          ...stripRecipientCode(freshVendor),
          openStatus: getVendorOpenStatus(freshVendor.openingHours),
        },
      });
    }

    const vendor = await vendorModel.findById(vendorId).select("+payoutDetails +password");
    if (!vendor) {
      return res.status(404).json({ success: false, message: "Vendor not found" });
    }
    vendor.payoutDetails = nextPayoutDetails;
    await vendor.save();

    await ActivityLog.create({
      adminId: req.admin._id,
      action: "UPDATE_VENDOR_PAYOUT_DETAILS",
      targetType: "Vendor",
      targetId: vendor._id,
      details: `Updated payout details for vendor: ${vendor.storeName}`,
    });

    return res.status(200).json({
      success: true,
      message: `Payout bank updated to ${resolvedBankName} (${resolvedName})`,
      vendor: stripRecipientCode(vendor),
    });
  } catch (error) {
    console.error("Update vendor payout details error:", error);
    return res.status(500).json({
      success: false,
      message: error.response?.data?.message || error.message || "Error updating vendor payout details",
    });
  }
};

export const sendVendorOnboardingReminder = async (req, res) => {
  try {
    const { vendorId } = req.query;
    if (!vendorId) {
      return res.status(400).json({ success: false, message: "vendorId is required" });
    }

    let vendor = usePostgresAdminWrites()
      ? await adminMutationRepository.getVendor(vendorId)
      : await vendorModel.findById(vendorId)
        .select("+password +otp +otpExpires +passwordSetupToken +passwordSetupExpires");

    if (!vendor) {
      return res.status(404).json({ success: false, message: "Vendor not found" });
    }

    if (vendor.password) {
      return res.status(400).json({ success: false, message: "This vendor has already completed password setup." });
    }

    const vendorPortalUrl = (process.env.VENDOR_URL || "https://vendors.melachow.com").replace(/\/$/, "");
    const encodedEmail = encodeURIComponent(vendor.email);
    let subject;
    let content;
    let reminderType;

    if (!vendor.verified) {
      const otp = generateOTP();
      vendor.otp = otp;
      vendor.otpExpires = new Date(Date.now() + 10 * 60 * 1000);
      reminderType = "email_verification";
      subject = "Complete Your MelaChow Vendor Registration";
      content = `
        <p class="p">Hello ${vendor.name || "Vendor"},</p>
        <p class="p">Your restaurant application is awaiting email verification. Use the code below within 10 minutes, then create your password.</p>
        <div style="font-size: 30px; font-weight: 900; letter-spacing: 6px; text-align: center; margin: 28px 0; color: #F97316;">${otp}</div>
        <div style="text-align: center; margin: 32px 0;">
          <a href="${vendorPortalUrl}/vendors/auth/verify-registration?email=${encodedEmail}" class="button">Verify Email</a>
        </div>`;
    } else {
      const passwordSetupToken = generateResetToken();
      vendor.passwordSetupToken = passwordSetupToken;
      vendor.passwordSetupExpires = new Date(Date.now() + 30 * 60 * 1000);
      reminderType = "password_setup";
      subject = "Create Your MelaChow Vendor Password";
      const setupUrl = `${vendorPortalUrl}/vendors/auth/set-password?email=${encodedEmail}&token=${encodeURIComponent(passwordSetupToken)}`;
      content = `
        <p class="p">Hello ${vendor.name || "Vendor"},</p>
        <p class="p">Your email is verified, but your restaurant application still needs a password. Use the secure link below within 30 minutes.</p>
        <div style="text-align: center; margin: 32px 0;">
          <a href="${setupUrl}" class="button">Create Password</a>
        </div>`;
    }

    if (usePostgresAdminWrites()) {
      vendor = await adminMutationRepository.setVendorOnboardingReminder({
        vendorToken: vendorId,
        adminToken: req.admin?._id,
        type: reminderType,
        otp: reminderType === "email_verification" ? vendor.otp : null,
        otpExpires: reminderType === "email_verification" ? vendor.otpExpires : null,
        passwordSetupToken: reminderType === "password_setup" ? vendor.passwordSetupToken : null,
        passwordSetupExpires: reminderType === "password_setup" ? vendor.passwordSetupExpires : null,
      });
    } else {
      await vendor.save();
    }
    await sendMail({
      to: vendor.email,
      subject,
      html: wrapLayout("Complete Account Setup", content, "Vendor onboarding"),
    });
    if (!usePostgresAdminWrites()) {
      await ActivityLog.create({
        adminId: req.admin._id,
        action: "SEND_VENDOR_ONBOARDING_REMINDER",
        targetType: "Vendor",
        targetId: vendor._id,
        details: `Sent ${reminderType.replace("_", " ")} reminder to ${vendor.storeName}`,
      });
    }

    res.status(200).json({
      success: true,
      message: reminderType === "email_verification"
        ? "A fresh verification code and link were sent to the vendor."
        : "A secure password setup link was sent to the vendor.",
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message || "Failed to send onboarding reminder" });
  }
};

export const setVendorOpenOverride = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const { status } = req.body;
    if (!["schedule", "open", "closed"].includes(status)) {
      return res.status(400).json({ success: false, message: "status must be schedule, open, or closed" });
    }
    if(usePostgresAdminWrites()){const result=await adminMutationRepository.mutateVendor({vendorToken:vendorId,adminToken:req.admin._id,action:"open_override",data:{status}});if(result.error)return res.status(result.error==="not_found"?404:409).json({success:false,message:result.error==="cannot_force_open"?"A suspended, inactive, or unapproved vendor cannot be forced open":"Vendor not found"});const openStatus=getVendorOpenStatus(result.vendor.openingHours);return res.json({success:true,message:status==="schedule"?"Vendor returned to its normal schedule":`Vendor is now forced ${status}`,data:{openingHours:result.vendor.openingHours,openStatus}});}

    const vendor = await vendorModel.findById(vendorId);
    if (!vendor) return res.status(404).json({ success: false, message: "Vendor not found" });
    if (status === "open" && (!vendor.active || vendor.suspended || !vendor.verified || !vendor.isApproved)) {
      return res.status(409).json({ success: false, message: "A suspended, inactive, or unapproved vendor cannot be forced open" });
    }

    vendor.openingHours.adminOverride = {
      status,
      changedAt: new Date(),
      changedBy: req.admin._id,
    };
    await vendor.save();
    const openStatus = getVendorOpenStatus(vendor.openingHours);

    await ActivityLog.create({
      adminId: req.admin._id,
      action: "UPDATE_VENDOR_HOURS",
      targetType: "Vendor",
      targetId: vendor._id,
      details: `${vendor.storeName} operating status changed to ${status === "schedule" ? "normal schedule" : status}`,
      ipAddress: req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.ip,
      userAgent: req.headers["user-agent"] || "",
      metadata: { status, openStatus },
    });

    return res.json({
      success: true,
      message: status === "schedule" ? "Vendor returned to its normal schedule" : `Vendor is now forced ${status}`,
      data: { openingHours: vendor.openingHours, openStatus },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || "Failed to update vendor operating status" });
  }
};

// REJECT VENDOR
export const rejectVendor = async (req, res) => {
  try {
    const { vendorId, reason } = req.query;
    if(usePostgresAdminWrites()){const result=await adminMutationRepository.mutateVendor({vendorToken:vendorId,adminToken:req.admin._id,action:"reject",reason});if(result.error)return res.status(result.error==="not_found"?404:400).json({success:false,message:result.error==="already_approved"?"Vendor already approved, cannot reject.":"Vendor not found"});sendVendorRejectionEmail(result.vendor,reason).catch(()=>{});return res.status(200).json({success:true,message:"Vendor rejected successfully and notified via email",vendor:stripRecipientCode(result.vendor)});}

    const vendor = await vendorModel.findById(vendorId).select("+payoutDetails +password");
    if (!vendor)
      return res.status(404).json({ success: false, message: "Vendor not found" });

    if (vendor.isApproved)
      return res.status(400).json({ success: false, message: "Vendor already approved, cannot reject." });

    vendor.status = "rejected";
    vendor.rejectionReason = reason || "Your verification request has been rejected.";
    await vendor.save();

    // Send rejection email (Non-blocking)
    sendVendorRejectionEmail(vendor, reason).catch((emailError) => {
      console.error("Rejection email failed (non-blocking):", emailError.message);
    });

    // Log action
    await ActivityLog.create({
      adminId: req.admin._id,
      action: "REJECT_VENDOR",
      targetType: "Vendor",
      targetId: vendor._id,
      details: `Rejected vendor: ${vendor.storeName}. Reason: ${reason || "N/A"}`,
    });

    res.status(200).json({
      success: true,
      message: "Vendor rejected successfully and notified via email",
      vendor: stripRecipientCode(vendor),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error rejecting vendor",
      error: error.message,
    });
  }
};

// SUSPEND VENDOR
export const suspendVendor = async (req, res) => {
  try {
    const { vendorId, reason } = req.query;
    if(usePostgresAdminWrites()){const result=await adminMutationRepository.mutateVendor({vendorToken:vendorId,adminToken:req.admin._id,action:"suspend",reason});if(result.error)return res.status(result.error==="not_found"?404:400).json({success:false,message:result.error==="already_suspended"?"Vendor is already suspended.":"Vendor not found"});sendVendorSuspensionEmail(result.vendor,result.vendor.suspensionReason).catch(()=>{});return res.status(200).json({success:true,message:"Vendor suspended successfully and notified via email",vendor:stripRecipientCode(result.vendor)});}

    // Find vendor
    const vendor = await vendorModel.findById(vendorId).select("+payoutDetails +password");
    if (!vendor)
      return res.status(404).json({ success: false, message: "Vendor not found" });

    // Check if already suspended
    if (vendor.suspended)
      return res.status(400).json({ success: false, message: "Vendor is already suspended." });

    // Update vendor status
    vendor.suspended = true;
    vendor.suspensionReason =
      reason || "Your account has been suspended due to policy violations.";
    await vendor.save();

    // TODO: When vendor/user is suspended, their current token cannot be
    // blocklisted server-side without token storage. This is handled at
    // next request via account status check in the auth middleware.
    // Full revocation requires storing the current token on the User/Vendor
    // document — implement in a future hardening pass.

    // Send suspension email (Non-blocking)
    sendVendorSuspensionEmail(vendor, vendor.suspensionReason).catch((emailError) => {
      console.error("Suspension email failed (non-blocking):", emailError.message);
    });

    // Log action
    await ActivityLog.create({
      adminId: req.admin._id,
      action: "SUSPEND_VENDOR",
      targetType: "Vendor",
      targetId: vendor._id,
      details: `Suspended vendor: ${vendor.storeName}. Reason: ${reason || "N/A"}`,
    });

    res.status(200).json({
      success: true,
      message: "Vendor suspended successfully and notified via email",
      vendor: stripRecipientCode(vendor),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error suspending vendor",
      error: error.message,
    });
  }
};

// REACTIVATE VENDOR
export const reactivateVendor = async (req, res) => {
  try {
    const { vendorId } = req.query;
    if(usePostgresAdminWrites()){const result=await adminMutationRepository.mutateVendor({vendorToken:vendorId,adminToken:req.admin._id,action:"reactivate"});if(result.error)return res.status(result.error==="not_found"?404:400).json({success:false,message:result.error==="not_suspended"?"Vendor is not suspended":"Vendor not found"});sendVendorReactivationEmail(result.vendor).catch(()=>{});return res.status(200).json({success:true,message:"Vendor reactivated successfully",vendor:stripRecipientCode(result.vendor)});}

    const vendor = await vendorModel.findById(vendorId).select("+payoutDetails +password");
    if (!vendor)
      return res.status(404).json({ success: false, message: "Vendor not found" });

    if (!vendor.suspended)
      return res.status(400).json({ success: false, message: "Vendor is not suspended" });

    vendor.suspended = false;
    vendor.suspensionReason = null;
    await vendor.save();

    // Optional email (Non-blocking)
    sendVendorReactivationEmail(vendor).catch((emailError) => {
      console.error("Reactivation email failed (non-blocking):", emailError.message);
    });

    // Log action
    await ActivityLog.create({
      adminId: req.admin._id,
      action: "REACTIVATE_VENDOR",
      targetType: "Vendor",
      targetId: vendor._id,
      details: `Reactivated vendor: ${vendor.storeName}`,
    });

    res.status(200).json({
      success: true,
      message: "Vendor reactivated successfully",
      vendor: stripRecipientCode(vendor),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Error reactivating vendor",
      error: error.message,
    });
  }
};


// ============================
// VENDOR MANAGEMENT CONTROLLER
// ============================

// Get all vendors (optionally filter by status, verified, suspended)
export const getAllVendors = async (req, res) => {
  try {
    if (usePostgresAdminWrites()) {
      const result = await adminDirectoryRepository.listVendors(req.query);
      result.vendors = result.vendors.map((vendor) => ({ ...stripRecipientCode(vendor), openStatus: getVendorOpenStatus(vendor.openingHours) }));
      return res.status(200).json(result);
    }
    const { verified, suspended, active, isApproved, search } = req.query;
    const filters = {};

    if (verified !== undefined) filters.verified = verified === "true";
    if (suspended !== undefined) filters.suspended = suspended === "true";
    if (active !== undefined) filters.active = active === "true";
    if (isApproved !== undefined) filters.isApproved = isApproved === "true";
    if (search) {
      filters.$or = [
        { storeName: { $regex: search, $options: "i" } },
        { email: { $regex: search, $options: "i" } },
        { phone: { $regex: search, $options: "i" } },
      ];
    }

    const vendors = await vendorModel.find(filters)
      .select("+payoutDetails")
      .populate("wallet")
      .populate("foods")
      .sort({ createdAt: -1 })
      .lean();

    const vendorsWithOperations = vendors.map((vendor) => ({
      ...stripRecipientCode(vendor),
      openStatus: getVendorOpenStatus(vendor.openingHours),
    }));

    res.json({ success: true, count: vendorsWithOperations.length, vendors: vendorsWithOperations });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Get single vendor details
export const getVendor = async (req, res) => {
  try {
    const { vendorId } = req.query;
    if (!vendorId)
      return res.status(400).json({ success: false, message: "vendorId is required" });

    if (usePostgresAdminWrites()) {
      const vendor = await adminDirectoryRepository.getVendor(vendorId);
      if (!vendor) return res.status(404).json({ success: false, message: "Vendor not found" });
      return res.status(200).json({ success: true, vendor: { ...stripRecipientCode(vendor), openStatus: getVendorOpenStatus(vendor.openingHours) } });
    }

    const vendor = await vendorModel.findById(vendorId)
      .select("+payoutDetails +password")
      .populate("wallet")
      .populate({
        path: "foods",
        populate: {
          path: "activePromotions",
          model: "Discount",
          select: "code description type value scope minOrderAmount maxDiscountAmount usageLimit usageCount userUsageLimit isActive startDate endDate fundedBy",
        },
      });

    if (!vendor)
      return res.status(404).json({ success: false, message: "Vendor not found" });

    const [menuItems, comboItems, orderMetrics, withdrawals, recentOrders] = await Promise.all([
      MenuItem.find({ vendor_id: vendorId }).lean(),
      ComboItem.find({ vendor_id: vendorId }).lean(),
      VendorOrder.aggregate([
        { $match: { restaurantId: vendor._id } },
        { $group: {
          _id: null,
          totalOrders: { $sum: 1 },
          completedOrders: { $sum: { $cond: [{ $in: ["$orderStatus", ["delivered", "completed"]] }, 1, 0] } },
          activeOrders: { $sum: { $cond: [{ $in: ["$orderStatus", ["accepted", "preparing", "ready_for_pickup", "rider_assigned", "out_for_delivery"]] }, 1, 0] } },
          cancelledOrders: { $sum: { $cond: [{ $eq: ["$orderStatus", "cancelled"] }, 1, 0] } },
          grossSales: { $sum: { $add: [{ $ifNull: ["$vendorTotal", 0] }, { $ifNull: ["$commission", 0] }] } },
          commission: { $sum: { $ifNull: ["$commission", 0] } },
          escrowHeld: { $sum: { $cond: [{ $eq: ["$escrowReleased", false] }, { $ifNull: ["$escrowAmount", 0] }, 0] } },
          escrowReleased: { $sum: { $cond: [{ $eq: ["$escrowReleased", true] }, { $ifNull: ["$escrowAmount", 0] }, 0] } },
        } },
      ]),
      Withdrawal.aggregate([
        { $match: { vendorId: vendor._id } },
        { $group: {
          _id: null,
          paidOut: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, { $ifNull: ["$netAmount", 0] }, 0] } },
          pendingPayout: { $sum: { $cond: [{ $in: ["$status", ["pending", "processing"]] }, { $ifNull: ["$requestedAmount", 0] }, 0] } },
          payoutCount: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
        } },
      ]),
      VendorOrder.find({ restaurantId: vendor._id })
        .sort({ updatedAt: -1 }).limit(5)
        .populate("userOrderId", "orderId paymentStatus total createdAt")
        .select("orderStatus vendorTotal escrowAmount escrowReleased updatedAt userOrderId").lean(),
    ]);
    
    // We convert to plain object to attach new arrays
    // Admins only need to know whether onboarding is complete. Never expose
    // the vendor's password hash in an API response.
    const hasPassword = Boolean(vendor.password);
    const vendorObj = stripRecipientCode(vendor);
    delete vendorObj.password;
    vendorObj.hasPassword = hasPassword;
    vendorObj.openStatus = getVendorOpenStatus(vendor.openingHours);
    vendorObj.menuItems = menuItems;
    vendorObj.comboItems = comboItems;
    let metrics = orderMetrics[0] || {};
    const payout = withdrawals[0] || {};
    let recentOrderHistory = recentOrders;
    let historySource = "vendor_orders";

    // Some older orders incremented vendor.totalOrders/totalSales before the
    // VendorOrder settlement record was introduced. Retain their operational
    // history instead of showing an incorrect all-zero profile. Escrow and
    // payout values remain unavailable for these legacy records because there
    // is no settlement trail to audit.
    if (!metrics.totalOrders && vendor.totalOrders > 0) {
      const legacyOrders = await Order.find({ "items.restaurantId": vendor._id })
        .sort({ updatedAt: -1 }).limit(5)
        .select("orderId orderStatus paymentStatus total createdAt updatedAt").lean();
      const statuses = legacyOrders.reduce((count, order) => {
        count[order.orderStatus] = (count[order.orderStatus] || 0) + 1;
        return count;
      }, {});
      metrics = {
        totalOrders: vendor.totalOrders,
        completedOrders: (statuses.delivered || 0) + (statuses.completed || 0),
        activeOrders: (statuses.accepted || 0) + (statuses.preparing || 0) + (statuses.ready_for_pickup || 0) + (statuses.rider_assigned || 0) + (statuses.out_for_delivery || 0),
        cancelledOrders: statuses.cancelled || 0,
        grossSales: vendor.totalSales || 0,
      };
      recentOrderHistory = legacyOrders.map((order) => ({
        _id: order._id,
        orderStatus: order.orderStatus,
        vendorTotal: null,
        escrowAmount: null,
        escrowReleased: null,
        updatedAt: order.updatedAt,
        userOrderId: { orderId: order.orderId, paymentStatus: order.paymentStatus, total: order.total },
      }));
      historySource = "legacy_orders";
    }
    vendorObj.adminOverview = {
      totalOrders: metrics.totalOrders || 0,
      completedOrders: metrics.completedOrders || 0,
      activeOrders: metrics.activeOrders || 0,
      cancelledOrders: metrics.cancelledOrders || 0,
      grossSales: metrics.grossSales || 0,
      commission: metrics.commission || 0,
      escrowHeld: metrics.escrowHeld || 0,
      escrowReleased: metrics.escrowReleased || 0,
      walletBalance: vendor.wallet?.balance || 0,
      paidOut: payout.paidOut || 0,
      pendingPayout: (vendor.wallet?.balance || 0) + (payout.pendingPayout || 0),
      inFlightPayout: payout.pendingPayout || 0,
      payoutCount: payout.payoutCount || 0,
      recentOrders: recentOrderHistory,
      historySource,
    };

    res.json({ success: true, vendor: vendorObj });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Approve or reject vendor KYC


// Suspend or reactivate vendor
export const toggleVendorStatus = async (req, res) => {
  try {
    const { vendorId, suspended } = req.query;

    if (!vendorId)
      return res.status(400).json({ success: false, message: "vendorId is required" });
    if(usePostgresAdminWrites()){const isSuspended=suspended==="true",result=await adminMutationRepository.mutateVendor({vendorToken:vendorId,adminToken:req.admin._id,action:isSuspended?"suspend":"reactivate"});if(result.error&&result.error!=="already_suspended"&&result.error!=="not_suspended")return res.status(404).json({success:false,message:"Vendor not found"});const vendor=result.vendor||await adminMutationRepository.getVendor(vendorId);return res.status(200).json({success:true,message:`Vendor has been ${isSuspended?"suspended":"reactivated"} successfully`,vendor:stripRecipientCode(vendor)});}

    const vendor = await vendorModel.findById(vendorId).select("+payoutDetails +password");
    if (!vendor)
      return res.status(404).json({ success: false, message: "Vendor not found" });

    // Convert 'suspended' query string ("true"/"false") to boolean
    const isSuspended = suspended === "true";

    // Update vendor suspension status
    vendor.suspended = isSuspended;
    await vendor.save();

    // TODO: When vendor/user is suspended, their current token cannot be
    // blocklisted server-side without token storage. This is handled at
    // next request via account status check in the auth middleware.
    // Full revocation requires storing the current token on the User/Vendor
    // document — implement in a future hardening pass.

    res.status(200).json({
      success: true,
      message: `Vendor has been ${isSuspended ? "suspended" : "reactivated"} successfully`,
      vendor: stripRecipientCode(vendor),
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: "Error toggling vendor status",
      error: err.message,
    });
  }
};


// Update vendor commission rate
export const updateCommission = async (req, res) => {
  try {
    const { commissionRate } = req.body;

    if (!commissionRate)
      return res
        .status(400)
        .json({ success: false, message: "commissionRate is required" });

    const newRate = parseFloat(commissionRate);
    if (isNaN(newRate))
      return res
        .status(400)
        .json({ success: false, message: "Invalid commission rate" });
    if(usePostgresAdminWrites()){const result=await adminMutationRepository.updateAllCommission({adminToken:req.admin._id,commissionRate:newRate});return res.status(200).json({success:true,message:`Commission rate updated to ${newRate}% for all vendors`,updatedCount:result.modifiedCount});}

    // Update all vendors' commission rate
    const result = await vendorModel.updateMany({}, { $set: { commissionRate: newRate } });

    // Log action
    await ActivityLog.create({
      adminId: req.admin._id,
      action: "UPDATE_COMMISSION",
      targetType: "Commission",
      details: `Updated global commission rate to ${newRate}% for all vendors`,
    });

    res.status(200).json({
      success: true,
      message: `Commission rate updated to ${newRate}% for all vendors`,
      updatedCount: result.modifiedCount,
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: "Error updating commission rate for all vendors",
      error: err.message,
    });
  }
};

// Vendor performance metrics
export const getVendorPerformance = async (req, res) => {
  try {
    const { vendorId } = req.query;
    if (!vendorId)
      return res.status(400).json({ success: false, message: "vendorId is required" });

    if (usePostgresAdminWrites()) {
      const vendor = await adminDirectoryRepository.getVendor(vendorId);
      if (!vendor) return res.status(404).json({ success: false, message: "Vendor not found" });
      return res.status(200).json({ success: true, metrics: {
        totalSales: vendor.totalSales,
        totalOrders: vendor.adminOverview?.totalOrders || vendor.totalOrders || 0,
        rating: vendor.rating,
        ratingCount: vendor.ratingCount,
        foodCount: (vendor.foods?.length || 0) + (vendor.menuItems?.length || 0) + (vendor.comboItems?.length || 0),
        walletBalance: vendor.wallet?.balance || 0,
      } });
    }

    const vendor = await vendorModel.findById(vendorId)
      .populate("foods")
      .populate("wallet");

    if (!vendor)
      return res.status(404).json({ success: false, message: "Vendor not found" });

    const metrics = {
      totalSales: vendor.totalSales,
      totalOrders: vendor.totalOrders,
      rating: vendor.rating,
      ratingCount: vendor.ratingCount,
      foodCount: vendor.foods?.length || 0,
      walletBalance: vendor.wallet?.balance || 0,
    };

    res.json({ success: true, metrics });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Vendor foods
export const getVendorFoods = async (req, res) => {
  try {
    const { vendorId } = req.query;
    if (!vendorId)
      return res.status(400).json({ success: false, message: "vendorId is required" });

    const foods = await Food.find({ vendor: vendorId }).sort({ createdAt: -1 });
    res.json({ success: true, count: foods.length, foods });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * PATCH /api/admin/vendors/:vendorId/delivery-mode
 * Admin only. Switch whether a vendor manages their own delivery
 * or uses MelaChow platform riders.
 * Body: { deliveryManagedBy: "vendor" | "admin" }
 */
/**
 * @deprecated All deliveries are now platform-managed.
 * Vendor-managed delivery has been permanently retired.
 * This endpoint is disabled and will be removed in a future cleanup.
 */
export const updateVendorDeliveryMode = async (req, res) => {
    return res.status(410).json({
        success: false,
        message:
            "Vendor-managed delivery has been retired. " +
            "All deliveries are handled by the MelaChow platform.",
    });
};

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const resolveVendorRowForAdmin = async (token) => {
  if (!token) return null;
  const raw = String(token).trim();
  return prisma.vendor.findFirst({
    where: uuidRegex.test(raw) ? { id: raw } : { legacyMongoId: raw },
  });
};

/**
 * PATCH /api/admin/vendors/:vendorId/activity
 * Unified admin activity controls: active (visible/paused), payoutEnabled, and openStatus override.
 */
export const updateVendorActivity = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const { active, payoutEnabled, openStatus } = req.body || {};
    const vendor = await resolveVendorRowForAdmin(vendorId);
    if (!vendor || vendor.deletedAt) {
      return res.status(404).json({ success: false, message: "Vendor not found" });
    }

    const updateData = {};
    const changes = [];

    if (typeof active === "boolean") {
      updateData.active = active;
      changes.push(active ? "Store set to Active" : "Store paused (hidden from customers)");
    }

    if (typeof payoutEnabled === "boolean") {
      const existingPayout =
        vendor.payoutDetails && typeof vendor.payoutDetails === "object"
          ? { ...vendor.payoutDetails }
          : {};
      updateData.payoutDetails = {
        ...existingPayout,
        payoutEnabled,
      };
      changes.push(payoutEnabled ? "Payouts enabled" : "Payouts paused");
    }

    if (openStatus !== undefined) {
      if (!["open", "closed", "schedule"].includes(openStatus)) {
        return res.status(400).json({
          success: false,
          message: "openStatus must be 'open', 'closed', or 'schedule'",
        });
      }
      const existingHours =
        vendor.openingHours && typeof vendor.openingHours === "object"
          ? { ...vendor.openingHours }
          : {};
      existingHours.adminOverride =
        openStatus === "schedule"
          ? { status: "schedule", updatedAt: new Date().toISOString(), updatedBy: String(req.admin?._id || "") }
          : { status: openStatus, updatedAt: new Date().toISOString(), updatedBy: String(req.admin?._id || "") };
      updateData.openingHours = existingHours;
      changes.push(
        openStatus === "schedule"
          ? "Restored to scheduled hours"
          : `Store forced ${openStatus}`
      );
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ success: false, message: "No activity fields provided" });
    }

    const updated = await prisma.vendor.update({
      where: { id: vendor.id },
      data: updateData,
    });
    if (updateData.active !== undefined) {
      import("../../../services/logistics/samkaBusinessSync.service.js")
        .then(({ triggerSamkaVendorSync }) => triggerSamkaVendorSync(updated.id))
        .catch(() => {});
    }

    const safePayout = stripRecipientCode({ payoutDetails: updated.payoutDetails }).payoutDetails;
    return res.status(200).json({
      success: true,
      message: changes.join(" · "),
      data: {
        active: updated.active,
        payoutDetails: safePayout,
        openingHours: updated.openingHours,
        openStatus: getVendorOpenStatus(updated.openingHours),
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * PATCH /api/admin/vendors/:vendorId/menu/:itemId/availability
 * Lets admin toggle any vendor MenuItem, ComboItem, or legacy Food in/out of stock.
 */
export const updateVendorMenuItemAvailability = async (req, res) => {
  try {
    const { vendorId, itemId } = req.params;
    const { itemType = "menuItem", isAvailable } = req.body || {};

    if (typeof isAvailable !== "boolean") {
      return res.status(400).json({ success: false, message: "isAvailable (boolean) is required" });
    }

    const vendor = await resolveVendorRowForAdmin(vendorId);
    if (!vendor || vendor.deletedAt) {
      return res.status(404).json({ success: false, message: "Vendor not found" });
    }

    const rawItem = String(itemId || "").trim();
    const idWhere = uuidRegex.test(rawItem) ? { id: rawItem } : { legacyMongoId: rawItem };

    if (itemType === "combo") {
      const item = await prisma.comboItem.findFirst({ where: { vendorId: vendor.id, ...idWhere } });
      if (!item) return res.status(404).json({ success: false, message: "Combo item not found" });
      await prisma.comboItem.update({
        where: { id: item.id },
        data: { isAvailable, isInStock: isAvailable },
      });
      return res.status(200).json({
        success: true,
        message: `${item.name} marked ${isAvailable ? "in stock" : "out of stock"}`,
        data: { itemId: item.legacyMongoId || item.id, itemType: "combo", isAvailable },
      });
    }

    if (itemType === "food") {
      const item = await prisma.food.findFirst({ where: { vendorId: vendor.id, ...idWhere } });
      if (!item) return res.status(404).json({ success: false, message: "Food item not found" });
      await prisma.food.update({
        where: { id: item.id },
        data: { available: isAvailable },
      });
      return res.status(200).json({
        success: true,
        message: `${item.name} marked ${isAvailable ? "in stock" : "out of stock"}`,
        data: { itemId: item.legacyMongoId || item.id, itemType: "food", isAvailable },
      });
    }

    // Default: MenuItem
    const item = await prisma.menuItem.findFirst({ where: { vendorId: vendor.id, ...idWhere } });
    if (!item) return res.status(404).json({ success: false, message: "Menu item not found" });
    await prisma.menuItem.update({
      where: { id: item.id },
      data: { isAvailable, isInStock: isAvailable },
    });
    return res.status(200).json({
      success: true,
      message: `${item.name} marked ${isAvailable ? "in stock" : "out of stock"}`,
      data: { itemId: item.legacyMongoId || item.id, itemType: "menuItem", isAvailable },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// Handle automatic commission split
// export const splitCommission = async ({ vendorId, totalAmount, description }) => {
//   const session = await mongoose.startSession();
//   session.startTransaction();
//   try {
//     const vendor = await vendorModel.findById(vendorId).populate("wallet").session(session);
//     if (!vendor) throw new Error("Vendor not found");

//     const adminWallet = await Wallet.findOne({ ownerModel: "Admin" }).session(session);
//     if (!adminWallet) throw new Error("Admin wallet not found");

//     const commissionAmount = totalAmount * vendor.commissionRate;
//     const vendorAmount = totalAmount - commissionAmount;

//     // Vendor wallet update
//     vendor.wallet.balance += vendorAmount;
//     vendor.wallet.transactions.push({
//       type: "credit",
//       amount: vendorAmount,
//       description,
//     });
//     await vendor.wallet.save({ session });

//     // Admin wallet update
//     adminWallet.balance += commissionAmount;
//     adminWallet.transactions.push({
//       type: "credit",
//       amount: commissionAmount,
//       description: `Commission from ${vendor.storeName}`,
//     });
//     await adminWallet.save({ session });

//     await session.commitTransaction();
//     session.endSession();

//     console.log(`💸 Commission split done: Vendor ${vendorAmount}, Admin ${commissionAmount}`);

//     // Later: trigger notifications (email/SMS/push)
//     return { vendorAmount, commissionAmount };
//   } catch (err) {
//     await session.abortTransaction();
//     session.endSession();
//     throw err;
//   }
// };

