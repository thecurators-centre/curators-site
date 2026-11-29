import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
}

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders })
  }

  if (req.method !== "POST") {
    return response({ error: "Метод не поддерживается." }, 405)
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? ""
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? ""
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""

    if (!supabaseUrl || !anonKey || !serviceKey) {
      throw new Error("На сервере не настроены переменные Supabase.")
    }

    // Проверяем JWT вызывающего пользователя.
    const authHeader = req.headers.get("Authorization")
    if (!authHeader?.startsWith("Bearer ")) {
      return response({ error: "Требуется авторизация." }, 401)
    }

    const token = authHeader.slice(7)
    const supabaseAuth = createClient(supabaseUrl, anonKey)
    const { data: authData, error: authError } =
      await supabaseAuth.auth.getUser(token)

    if (authError || !authData.user) {
      return response({ error: "Сессия недействительна. Войдите заново." }, 401)
    }

    const supabaseAdmin = createClient(supabaseUrl, serviceKey)
    const callerId = authData.user.id

    // Роль проверяется по profiles на сервере, а не по данным браузера.
    const { data: callerProfile, error: callerError } = await supabaseAdmin
      .from("profiles")
      .select("role")
      .eq("id", callerId)
      .single()

    if (callerError || !callerProfile) {
      return response({ error: "Не удалось проверить права пользователя." }, 403)
    }

    const callerRole = callerProfile.role
    const body = await req.json()
    const {
      action,
      login,
      password,
      full_name,
      role,
      teacher_id,
      surname,
      name,
      patronymic,
      age,
      grade,
      subjects,
      level,
      hourly_rate,
      about_student,
      schedule_month,
      schedule_year,
      schedule_days,
      tests,
      topics,
      iom,
      rate,
      phone,
      id,
    } = body

    // Получение списка учителей — только для администратора.
    if (action === "list_teachers") {
      if (callerRole !== "admin") {
        return response({ error: "Недостаточно прав." }, 403)
      }

      const { data, error } = await supabaseAdmin
        .from("profiles")
        .select("*")
        .eq("role", "teacher")
        .order("surname", { ascending: true })

      if (error) throw error
      return response(data ?? [])
    }

    // Изменение карточки учителя — только для администратора.
    if (action === "update_teacher") {
      if (callerRole !== "admin") {
        return response({ error: "Изменять карточки учителей может только администратор." }, 403)
      }

      if (!id || !surname?.trim() || !name?.trim()) {
        return response({ error: "Не переданы ID, фамилия или имя учителя." }, 400)
      }

      const { data, error } = await supabaseAdmin
        .from("profiles")
        .update({
          surname: surname.trim(),
          name: name.trim(),
          full_name: `${surname.trim()} ${name.trim()}`,
          rate: rate !== "" && rate != null ? parseInt(String(rate), 10) : null,
          phone: phone?.trim() ?? "",
          subject: subjects ?? "",
        })
        .eq("id", id)
        .eq("role", "teacher")
        .select("id")
        .maybeSingle()

      if (error) throw error
      if (!data) {
        return response({ error: "Учитель не найден. Карточка не изменена." }, 404)
      }

      return response({ success: true })
    }

    // Смена пароля — только для администратора и только учителю.
    if (action === "update_password") {
      if (callerRole !== "admin") {
        return response({ error: "Менять пароль учителя может только администратор." }, 403)
      }

      if (!id || typeof password !== "string" || password.length < 6) {
        return response({ error: "Укажите пароль длиной не менее 6 символов." }, 400)
      }

      const { data: target, error: targetError } = await supabaseAdmin
        .from("profiles")
        .select("id")
        .eq("id", id)
        .eq("role", "teacher")
        .maybeSingle()

      if (targetError) throw targetError
      if (!target) return response({ error: "Учитель не найден." }, 404)

      const { error } = await supabaseAdmin.auth.admin.updateUserById(id, {
        password,
      })

      if (error) throw error
      return response({ success: true })
    }

    // Создание учителя — только администратором.
    if (role === "teacher" && callerRole !== "admin") {
      return response({ error: "Создавать учителей может только администратор." }, 403)
    }

    // Создание учеников оставлено совместимым с прежней схемой:
    // администратор или учитель, короткий логин, домен добавляется здесь.
    if (role === "student" && !["admin", "teacher"].includes(callerRole)) {
      return response({ error: "Недостаточно прав для создания ученика." }, 403)
    }

    if (!["teacher", "student"].includes(role)) {
      return response({ error: "Недопустимая роль пользователя." }, 400)
    }

    if (!login || !password) {
      return response({ error: "Не передан логин или пароль." }, 400)
    }

    let email = String(login).trim().toLowerCase()

    if (role === "teacher" && !email.includes("@")) {
      return response({ error: "Для учителя необходимо указать полный email." }, 400)
    }

    if (role === "student") {
      email = `${email}@student.curators.local`
    }

    // Создаём пользователя Auth.
    const { data: userData, error: authCreateError } =
      await supabaseAdmin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
      })

    if (authCreateError) {
      return response({ error: `Ошибка создания Auth-пользователя: ${authCreateError.message}` }, 400)
    }

    const userId = userData.user.id

    // Создаём профиль.
    const { error: profileError } = await supabaseAdmin
      .from("profiles")
      .insert([{
        id: userId,
        role,
        full_name: full_name || `${surname ?? ""} ${name ?? ""}`.trim(),
        login: String(login).trim(),
        surname,
        name,
        rate: rate ? parseInt(String(rate), 10) : null,
        phone,
        subject: subjects,
      }])

    if (profileError) {
      await supabaseAdmin.auth.admin.deleteUser(userId)
      return response({ error: `Ошибка создания профиля: ${profileError.message}` }, 400)
    }

    // Прежняя логика создания записи ученика сохранена.
    if (role === "student") {
      const { error: studentError } = await supabaseAdmin
        .from("students")
        .insert([{
          id: userId,
          login: String(login).trim(),
          password,
          surname: surname || "",
          name: name || "",
          patronymic: patronymic || "",
          age: age ? parseInt(String(age), 10) : null,
          grade: grade || "",
          subjects: subjects || "",
          level: level ? parseInt(String(level), 10) : 3,
          hourly_rate: hourly_rate ? parseInt(String(hourly_rate), 10) : null,
          about_student: about_student || "",
          schedule_month: schedule_month || "0",
          schedule_year: schedule_year || "2026",
          schedule_days: schedule_days || "",
          tests: tests || "",
          topics: topics || "",
          iom: iom || "",
          teacher_id: teacher_id || null,
        }])

      if (studentError) {
        await supabaseAdmin.from("profiles").delete().eq("id", userId)
        await supabaseAdmin.auth.admin.deleteUser(userId)
        return response({ error: `Ошибка создания записи ученика: ${studentError.message}` }, 400)
      }
    }

    return response({ success: true, user_id: userId })
  } catch (error) {
    console.error("create-teacher function error:", error)
    return response({
      error: error instanceof Error ? error.message : String(error),
    }, 400)
  }
})
